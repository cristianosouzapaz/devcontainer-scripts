import { readJson } from '../lib/json'
import { formatIssueReferences } from '../domain/messages'
import { fail, formatErrorLine, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { Identity, VerifyEvidence, VerifyRecord, VerifyStage } from '../../types'
import { parseVerifyEvidence, sameIdentity } from '../domain/records'
import type { Unit } from '../domain/records'
import type { Evidence, UnitSlice } from '../domain/step-states'
import type { EnginePort } from './engine-port'
import { atomicReplace } from './record-store'
import { readUnit } from './branch-units'
import { readSession } from './session-records'
import { readCommonDir, recordsPath } from './record-paths'
import { readGit, readRepositoryRoot } from './repository'
import { hashObject, runGit } from '../lib/git'
import type { FinishedCommand } from './run-command'
import type { ConfigResult } from './verify-config'
import { formatExit } from '../domain/process-exit'
import { readProcessState } from './process-state'
import { isTurnRunning } from './turn-evidence'
import { sessionMemory } from './session-memory'
import { readUnitSlice } from './unit-slice'
import { configPath, coversSelection, isVerifyApproved, readRepositoryConfig, readSliceConfig, selectVerify } from './verify-config'
import { approvalScript } from '../domain/bash-guards-flow'
import { quoteIfNeeded } from '../lib/shell'
import { facts } from '../domain/facts'
import { isTicketListed } from './verify-queue'
import type { VerifyLock } from './verify-queue'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, Read } from '../lib/read'
import { isDelegatedChange } from './delegated-commits'
import { readDelegation, recordedParents } from './delegation-coverage'

/** Binds shared evidence to content and to the stage it ran at, so a pass at one stage never stands for the other. */
interface EvidenceKey extends Pick<VerifyRecord, 'tree' | 'configBlob' | 'commands'> { stage: VerifyStage }

/**
 * Shortens a config blob id to the prefix the preview prints and the approval command names.
 * @param blob - The config blob id.
 * @returns The first twelve characters.
 */
const shortenBlob = (blob: string): string => blob.slice(0, 12)

/**
 * Names the terminal command that approves a config: the mod's approval script, by its absolute path, and the config's id.
 * @param port - Engine calls.
 * @param blob - The config blob id.
 * @returns The command line the user runs in their own terminal.
 */
export async function composeApprovalCommand(port: EnginePort, blob: string): Promise<string> {
  return `bash ${quoteIfNeeded(`${await port.readPluginRoot()}/scripts/${approvalScript}`)} ${shortenBlob(blob)}`
}

/**
 * Reads the config a preview shows: the unit tree's, or without a unit the working tree's, stored in the object database so the
 * approval script finds it by its id.
 * @param port - Engine calls.
 * @returns The config as read.
 */
async function readPreviewedConfig(port: EnginePort): Promise<Awaited<ReturnType<typeof readSliceConfig>>> {
  const session = await readSession(port)
  const git = await readGit(port)
  // read site: verify.readPreviewedConfig.root
  // why: the root's own config result words the failed root read, with or without a unit.
  if (git.kind === 'unreadable') return readRepositoryConfig(port, git)
  if (session.unit) {
    // read site: verify.readPreviewedConfig
    return readSliceConfig(port, git.kind === 'found' ? await readUnitSlice(port, session.unit, await readUnit(port, session.unit), git.value) : { isOk: true, value: null })
  }
  const root = await readRepositoryRoot(port)
  const loaded = await readRepositoryConfig(port, root)
  if (loaded.kind !== 'valid' || root.kind !== 'found') return loaded
  const stored = await runGit(port.processes, ['hash-object', '-w', '--stdin'], await port.files.read(`${root.value}/${configPath}`))
  return stored.exitCode === 0 && stored.stdout.trim() === loaded.blob ? loaded : { kind: 'invalid', fact: '$: cannot store the config for its approval' }
}

/**
 * Shows the config, its id and the terminal command that approves it; approving is never done here, since any agent can type
 * into any pane.
 * @param port - Engine calls.
 * @returns The preview for the user, or the reason there is no config to show.
 */
export async function previewVerify(port: EnginePort): Promise<Result<string>> {
  const loaded = await readPreviewedConfig(port)
  if (loaded.kind !== 'valid') return fail(loaded.fact)
  const { blob, config } = loaded
  const preview = `Verify config ${shortenBlob(blob)}:\n${JSON.stringify(config, null, 2)}\n`
  const approved = await isVerifyApproved(port, blob).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)))
  if (approved instanceof Error) return fail(`${preview}Whether it is approved for this clone is unknown: ${approved.message}`)
  if (approved) return succeed(`${preview}It is approved for this clone.`)
  return succeed(`${preview}Approve it from your own terminal, never from a session: ${await composeApprovalCommand(port, blob)}`)
}

/**
 * Names the repository-wide evidence file of one content key, so a run counts for every unit on the same tree, config, selection and
 * stage.
 * @param port - Engine calls.
 * @param common - The git common directory.
 * @param key - The tree, config blob, selected commands and stage the run is bound to.
 * @returns The evidence file path.
 */
async function evidencePath(port: EnginePort, common: string, key: EvidenceKey): Promise<string> {
  const run = await hashObject(port.processes, JSON.stringify([key.tree, key.configBlob, key.commands, key.stage]))
  if (run.exitCode !== 0 || !run.stdout.trim()) throw new Error(run.stderr || 'cannot hash the Verify key')
  return recordsPath(common, 'v', `${run.stdout.trim()}.json`)
}

/**
 * Replaces the evidence of a run's content key with that run, the latest on the key.
 * @param port - Engine calls.
 * @param run - The recorded run.
 * @param origin - The unit the run ran in.
 * @throws When the common directory or the evidence file cannot be written or read, naming the failure.
 */
export async function writeVerifyEvidence(port: EnginePort, run: VerifyRecord & EvidenceKey, origin: Identity): Promise<void> {
  const read = await readCommonDir(port)
  // read site: verify.writeVerifyEvidence
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return
  const common = read.value
  const evidence: VerifyEvidence = { v: 1, run, origin }
  await atomicReplace(port, await evidencePath(port, common, run), JSON.stringify(evidence))
}

/**
 * Reads the latest run of any unit on a content key.
 * @param port - Engine calls.
 * @param key - The tree, config blob, selected commands and stage.
 * @returns The evidence, or null when none is recorded or readable, or when no repository holds the session.
 * @throws When the common directory holding the evidence cannot be read, naming that read, so no pass is credited from it.
 */
export async function readVerifyEvidence(port: EnginePort, key: EvidenceKey): Promise<VerifyEvidence | null> {
  const read = await readCommonDir(port)
  // read site: verify.readVerifyEvidence
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  if (read.kind === 'absent') return null
  // why: evidence that cannot be read counts as none, so Verify runs again rather than credit a pass it cannot check.
  return parseVerifyEvidence(await evidencePath(port, read.value, key).then(path => readJson(port.files, path)).catch(() => null))
}

/**
 * Names a unit by its issues, or by its branch when it has none.
 * @param identity - The unit identity.
 * @returns The label, such as `#<n>`.
 */
const nameUnit = (identity: Identity): string => identity.issues.length ? formatIssueReferences(identity.issues, ' ') : identity.branch

/**
 * Recomputes selection before accepting any stored result.
 * @param port - Engine calls.
 * @param slice - Current unit boundaries and content.
 * @param unit - Evidence merged across session files.
 * @param identity - The declared unit, whose Verify call in this session holds the slice while it waits or runs.
 * @param lock - The position's one read of the Verify lock list, which proves that call by its exact ticket id; null claims no call.
 * @param readConfig - Reads a tree's config; a fresh read when omitted.
 * @returns The Verify verdict, whether a run on this tree and base or a config blocker ends Code, and one short fact, absent before any run.
 */
export async function readVerifyState(port: EnginePort, slice: UnitSlice | null, unit: Unit, identity?: Identity | null, lock: VerifyLock | null = null,
  readConfig?: (tree: string) => Promise<ConfigResult>): Promise<Evidence['verify']> {
  const loaded = await readSliceConfig(port, { isOk: true, value: slice }, readConfig)
  if (loaded.kind === 'missing') return { isVerified: false, isReached: true, fact: loaded.fact, factCode: 'verify-config-missing' }
  if (loaded.kind === 'invalid') return { isVerified: false, isReached: true, fact: facts.verifyConfigInvalid, detail: loaded.fact }
  if (loaded.kind === 'unreadable') return { isVerified: false, isReached: true, fact: loaded.fact }
  const common = await readCommonDir(port)
  // read site: verify.readVerifyState
  if (common.kind === 'unreadable') return { isVerified: false, isReached: true, fact: describeReadFailure(common.failure) }
  if (!await isVerifyApproved(port, loaded.blob)) {
    const approval = await composeApprovalCommand(port, loaded.blob)
    // why: Yellow says the user blocks the unit, so the wait shows only once the unit has nothing else to do: its turn ended, or its Verify call was refused for this config (until then the unapproved config is a note on Code, which stays current); the turn and the Verify call are this session's own, so another unit judged from here, as a coordinator does, reads as waiting.
    const own = (await readSession(port)).unit
    const isOwnUnit = !!identity && !!own && sameIdentity(own, identity)
    // why: an ask this load saw whose write failed still counts, so the wait it began is shown; a turn this load cannot rule out is never taken for an idle unit.
    const asked = isOwnUnit ? sessionMemory.verifyAskedBlob ?? (await readProcessState(port))?.verifyAskedBlob : null
    if (isOwnUnit && isTurnRunning() && asked !== loaded.blob) return { isVerified: false, isReached: false, approval, approvalBlob: loaded.blob }
    return { isVerified: false, isReached: true, fact: facts.verifyConfigApproval, isWaitingApproval: true, approval, approvalBlob: loaded.blob }
  }
  if (!slice?.tree) return { isVerified: false, isReached: false }
  // why: A call that waits or runs records nothing until it ends, yet it already holds the change; older records on its tree no longer decide.
  const live = await isVerifyCallOn(port, slice, unit, identity, lock)
  if (live.kind === 'yes') return { isVerified: false, isReached: true, isRunning: true }
  // why: a run whose turn cannot be read may still hold the change, so Verify stays current with the failed read and nothing counts as verified or as not run.
  if (live.kind === 'unreadable') return { isVerified: false, isReached: true, fact: describeReadFailure(live.failure) }
  const selection = await selectVerify(port, loaded.config, slice.baseTree, slice.tree, 'unit')
  const shared = await readVerifyEvidence(port, { tree: slice.tree, configBlob: loaded.blob, commands: selection.commands, stage: 'unit' })
    .catch((error: unknown) => error instanceof Error ? error : new Error(String(error)))
  // why: shared evidence whose store cannot be read may hold this tree's run, so Verify stays current with the failed read and credits no pass.
  if (shared instanceof Error) return { isVerified: false, isReached: true, fact: shared.message }
  const isOwn = (run: VerifyRecord): boolean => unit.verifyRuns.some(own => own.runId === run.runId)
  const foreign = shared && !isOwn(shared.run) ? shared : null
  // why: any run on this tree and base ends Code whatever its outcome, config or selection (whether it verifies is judged below), and since the base only selects the commands, a run on this tree under an earlier base, as before a merge commit moved it, still counts when its config ran every command the current selection asks for.
  const onSlice = unit.verifyRuns.filter(run => run.tree === slice.tree
    && (run.base === slice.base || (run.configBlob === loaded.blob && coversSelection(run.commands, selection.commands))))
  const isReached = onSlice.length > 0 || !!foreign
  const outside: Judgement = isReached ? { kind: 'no' } : await isCommittedOutsideVerify(port, slice, unit, identity)
  if (outside.kind === 'yes') return { isVerified: false, isReached: true, isSetAside: true }
  // why: an unread delegation or record sets nothing aside, and the failed read is carried so the reader learns why Verify was not set aside.
  const unread = outside.kind === 'unreadable' ? { unread: outside.failure } : {}
  const records = [...onSlice.filter(run => run.configBlob === loaded.blob), ...(foreign ? [foreign.run] : [])].sort((a, b) => b.at - a.at)
  const matching = records.filter(run => coversSelection(run.commands, selection.commands))
  const decider = matching[0]
  const run = decider ? { run: `${decider.runId} in ${decider === foreign?.run ? nameUnit(foreign.origin) : 'this unit'}` } : {}
  if (decider?.outcome.kind === 'pass') {
    return { ...unread, isVerified: true, isReached, fact: selection.isLeftToCi ? facts.leftToCi : decider !== foreign?.run ? facts.verifyPassed
      : foreign.origin.issues[0] ? facts.verifyPassedIn(foreign.origin.issues[0]) : facts.verifyPassedElsewhere, ...run }
  }
  const outcome = records[0]?.outcome
  return { ...unread, isVerified: false, isReached, isError: outcome?.kind === 'fail' || outcome?.kind === 'timeout', fact: outcome?.kind === 'timeout' ? facts.verifyTimedOut(outcome.minutes)
    : outcome?.kind === 'fail' ? (outcome.signal ? facts.verifyFailedSignal : outcome.code === null ? facts.verifyFailed : facts.verifyFailedExit(outcome.code)) : undefined,
    ...(outcome?.kind === 'fail' && outcome.signal ? { detail: `failed, ${formatExit(outcome.code, outcome.signal)}` } : {}), ...run }
}

/**
 * Tells whether a delegated unit's slice ends on a commit made outside its tools after a Verify of the unit on another tree, so Verify is set
 * aside rather than shown as the step the unit is stuck at. Only a delegated unit commits through the commit tool, so elsewhere a commit after
 * Verify is the user's normal path and reopens Code; work committed before any Verify of the unit is still verified first.
 * @param port - Engine calls.
 * @param slice - Current unit boundaries and content, with no Verify record on its tree.
 * @param unit - The unit's Verify records.
 * @param identity - The declared unit, whose issues tell whether it is delegated.
 * @returns Yes when the clean end carries a change no delegated record holds, re-signed or not; unreadable, naming the read, when the
 * delegation, the change or the records cannot be read, which never sets Verify aside.
 */
async function isCommittedOutsideVerify(port: EnginePort, slice: UnitSlice, unit: Unit, identity: Identity | null | undefined): Promise<Judgement> {
  if (!identity || !slice.isClean || slice.commits === 0 || !unit.verifyRuns.some(run => run.tree !== slice.tree)) return { kind: 'no' }
  // read site: verify.isCommittedOutsideVerify
  const delegation = await readDelegation(port, identity.issues, recordedParents('read')).catch((error: unknown): Read<unknown> =>
    ({ kind: 'unreadable', failure: { what: 'the delegation records', isPlural: true, error: formatErrorLine(error), check: '/flow status' } }))
  if (delegation.kind !== 'found') return delegation.kind === 'absent' ? { kind: 'no' } : delegation
  const held = await isDelegatedChange(port, slice.end)
  return held.kind === 'unreadable' ? held : { kind: held.kind === 'no' ? 'yes' : 'no' }
}

/**
 * Tells whether this session's Verify call of the unit holds or waits for its queue turn on the slice's tree and base: the call recorded
 * at its join, and the kernel list showing its exact ticket id, so a call of another tree, another ticket or an ended hold claims nothing.
 * @param port - Engine calls.
 * @param slice - Current unit boundaries and content.
 * @param unit - The unit, whose generation the call belongs to.
 * @param identity - The declared unit.
 * @param lock - The position's one read of the Verify lock list.
 * @returns Whether the call holds the slice, or unreadable when the list it is proved by cannot be read.
 */
async function isVerifyCallOn(port: EnginePort, slice: UnitSlice, unit: Unit, identity: Identity | null | undefined, lock: VerifyLock | null): Promise<Judgement> {
  const call = sessionMemory.verifyCalls.get(await port.readSessionId())
  const isOnSlice = !!call && !!identity && sameIdentity(call.identity, identity) && call.generation === unit.generation
    && call.tree === slice.tree && call.base === slice.base
  return isOnSlice && lock ? isTicketListed(lock, call.id) : { kind: 'no' }
}

/**
 * Converts an ended or timed-out command into its persistent outcome.
 * @param run - The command result after cancellation has been excluded.
 * @param minutes - The configured timeout duration.
 * @returns The timeout, pass, or exact process failure outcome.
 */
export function verifyOutcome(run: FinishedCommand, minutes: number): VerifyRecord['outcome'] {
  return run.kind === 'timeout' ? { kind: 'timeout', minutes } : run.code === 0 && run.signal === null ? { kind: 'pass' } : { kind: 'fail', code: run.code, signal: run.signal }
}
