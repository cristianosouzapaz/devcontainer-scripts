import { coordinatorAddress, parseUnitAddress } from '../domain/mail'
import type { Envelope } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { describeReadFailure } from '../domain/read-direction'
import { readLiveDelegation, recordedParents } from './delegation-coverage'
import type { EnginePort } from './engine-port'
import type { ReadFailure } from '../lib/read'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { readDeadLetter } from './mail-retry'
import { describeMailFault, readMailStrictly, readOwedMailStrictly, readOwnAddresses } from './mailbox'
import type { MailFault } from './mailbox'
import { locatePosition } from './position'
import { readSession } from './session-records'
import { readCommonDir } from './record-paths'
import { transactProcess } from './process-state'
import { noteRepeatAsked, readTurnFlags } from './turn-evidence'

/** A unit's open conversations: the ones it opened and waits on, and the ones it owes a reply, or why a mailbox they need could not be read. */
interface Conversations { awaited: Result<Envelope[]>; owed: Envelope[] | MailFault }

/** How many asked states the process state keeps: a state seen again after that many others asks once more. */
const turnEndKeyLimit = 20

/**
 * Reads a unit's open conversations with its coordinator from both mailboxes: a question or blocked it sent stays open until an answer
 * names it or a dead letter ends it, and an assign, cancel or question it received until it replied, an assign also until a later cancel's done; a blocked never closes an assign.
 * The unit's address carries its lifetime, so a message of an earlier lifetime, sent from or to another address, is neither awaited nor owed.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param unit - The unit's address.
 * @param coordinator - The coordinator's address.
 * @returns The open conversations, each read strictly: awaited fails, and owed is the fault, when a mailbox or dead letter it depends on cannot be read.
 */
async function readConversations(port: EnginePort, common: string, unit: string, coordinator: string): Promise<Conversations> {
  const [awaited, owed] = await Promise.all([readAwaitedStrictly(port, common, unit, coordinator), readOwedMailStrictly(port, common, unit)])
  return { awaited, owed }
}

/**
 * Reads the conversations a unit opened and waits on, by the turn end's rule, strictly: a mailbox directory or file that cannot be read,
 * an envelope that does not parse, or a dead letter that cannot be read leaves them unknown, never none.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param unit - The unit's address, of its current lifetime.
 * @param coordinator - The coordinator's address.
 * @returns The awaited questions and blockeds, or why they cannot be known.
 */
export async function readAwaitedStrictly(port: EnginePort, common: string, unit: string, coordinator: string): Promise<Result<Envelope[]>> {
  const [received, sent] = await Promise.all([readMailStrictly(port, common, unit), readMailStrictly(port, common, coordinator)])
  if (!Array.isArray(received)) return fail(describeMailFault(received).failure)
  if (!Array.isArray(sent)) return fail(describeMailFault(sent).failure)
  const opened = selectOpened(received, sent, unit)
  const letters = await Promise.all(opened.map(envelope => readDeadLetter(port, common, envelope.id)))
  const unread = letters.find((letter): letter is { kind: 'unreadable'; failure: ReadFailure } => letter.kind === 'unreadable')
  if (unread) return fail(describeReadFailure(unread.failure))
  return succeed(opened.filter((_, index) => letters[index]?.kind === 'absent'))
}

/**
 * Selects the questions and blockeds a unit sent that no message it received answers.
 * @param received - The unit's mailbox.
 * @param coordinatorMail - The coordinator's mailbox.
 * @param unit - The unit's address.
 * @returns The opened conversations, dead letters not yet ruled out.
 */
function selectOpened(received: readonly Envelope[], coordinatorMail: readonly Envelope[], unit: string): Envelope[] {
  return coordinatorMail.filter(envelope => envelope.from === unit && (envelope.kind === 'question' || envelope.kind === 'blocked')
    && !received.some(reply => reply.in_reply_to === envelope.id))
}

/**
 * Judges a delegated unit's turn end: when the agent sent no message after the last mail the turn took, the turn did not only read
 * informs, the unit waits on no conversation it opened and its step is not the user's, the turn end is blocked once per state, keyed on
 * records only, to ask for a message: done naming each open assign or cancel, or an inform when none is open. A turn this load did not
 * see start, as after a reload, is asked once more, worded as a possible repeat, since the ask made before the reload cannot be seen.
 * @param port - The engine calls.
 * @returns The block's text, or null when the turn ends.
 */
export async function judgeTurnEnd(port: EnginePort): Promise<string | null> {
  const flags = readTurnFlags()
  if (!flags || flags.hasSent || flags.isInformOnly || flags.isEmptyDoorbell || flags.isRepeatAsked) return null
  const read = await readCommonDir(port)
  // read site: turn-end.judgeTurnEnd.common
  if (read.kind !== 'found') return null
  const common = read.value
  const session = await readSession(port)
  const unit = (await readOwnAddresses(port)).find(address => parseUnitAddress(address) !== null)
  // read site: turn-end.judgeTurnEnd
  const delegation = unit && session.flow ? await readLiveDelegation(port, session.issues, recordedParents('read', session.info)) : null
  // why: an unread delegation asks for nothing, as the coordinator's stall report is the backstop for a unit that ends its turn silent.
  const scope = delegation?.kind === 'found' ? delegation.value : null
  if (!unit || !scope) return null
  const position = await locatePosition(port, session)
  const step = position?.current?.step
  // why: a user's step is not the coordinator's to lift, so the unit has nothing to send it.
  if (!step || step.isHuman) return null
  const { awaited, owed } = await readConversations(port, common, unit, coordinatorAddress(scope.sessionId))
  // why: an awaited set that cannot be read is never taken for a conversation the unit waits on, so a silent turn is still asked for its message.
  if (awaited.isOk && awaited.value.length) return null
  const key = [step.id, position.slice?.tree ?? '', ...awaited.isOk ? [] : [`awaited-unknown:${awaited.error}`],
    ...Array.isArray(owed) ? owed.map(envelope => envelope.id) : [`owed-unknown:${JSON.stringify(owed)}`]].join(':')
  /**
   * Tells whether the turn still owes its Stop a message, judged on the turn as it stands now, so a send that finished during the reads
   * above is never told it sent nothing.
   * @param keys - The asked states recorded now.
   * @returns Whether it does.
   */
  const isOwed = (keys: readonly string[]): boolean => {
    const now = readTurnFlags()
    return !!now && now.id === flags.id && !now.hasSent && !now.isRepeatAsked && (!now.isVouched || !keys.includes(key))
  }
  // why: claimed inside the compare-and-set, as two dispatches or two modules after a reload may judge one state, which asks once.
  const isNew = await transactProcess(port, held => isOwed(held.turnEndKeys)
    ? { state: { ...held, turnEndKeys: [...held.turnEndKeys.filter(each => each !== key), key].slice(-turnEndKeyLimit) }, result: true } : { state: held, result: false })
  if (!isNew) return null
  if (!flags.isVouched) noteRepeatAsked()
  // why: the ask states only what this load saw: a message sent before mail the turn took no longer reports on it, and a turn whose start it did not observe may have sent one.
  const what = !flags.isVouched ? ', and the mod reloaded since this turn\'s start could be observed and cannot tell whether this turn sent a message to its coordinator'
    : flags.hasTakenMail ? ' with no message to its coordinator since the last mail it took' : ' with no message to its coordinator'
  const lead = `This unit's turn ends at ${step.label}${what}, which does not read this pane.`
  const rest = 'question for a decision (its options and your proposal), or blocked for a stop only the coordinator or the user '
    + 'can lift. If the work goes on instead, go on. This is asked once for this state.'
  // why: whether done or inform is legal turns on the owed mail, so with it unknown only the kinds legal in every state are offered.
  if (!Array.isArray(owed)) {
    const { failure, check } = describeMailFault(owed)
    return markForAgent(`${lead} The mod ${failure}, which this unit's owed mail is read from, so whether an assign or cancel `
      + `waits on its done is unknown, and so is whether done or inform is legal now; ${check}. Report with send before you end it: ${rest}`)
  }
  // why: a step's done is its mod's to write, and an inform is refused while an assign or cancel waits on its done, so only the kinds legal now are offered.
  const open = owed.filter(envelope => envelope.kind === 'assign' || envelope.kind === 'cancel')
  const report = open.length ? `done in reply to ${open.map(envelope => `${envelope.kind} ${envelope.id}`).join(' and to ')} once it is finished` : 'inform for a report'
  return markForAgent(`${lead} Report with send before you end it: ${report}, ${rest}`)
}
