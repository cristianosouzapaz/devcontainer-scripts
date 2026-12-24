import { findWorktreeRoot, hasMovedSinceCut, judgeAncestry, listWorktrees, readExactRef, readGitOutput, readLocalBranchTips, readWorktrees } from '../lib/git'
import { listPullRequests } from '../lib/github'
import { isRecord } from '../lib/guards'
import { readRecordFile } from '../lib/json'
import { executeProcess } from '../lib/process'
import { fail, formatError, formatErrorLine, settle, succeed } from '../lib/result'
import { quoteWord } from '../lib/shell'
import { describeReadFailure } from '../domain/read-direction'
import type { Result } from '../lib/result'
import { parseUnitAddress } from '../domain/mail'
import { stop as stopAfter, unknown } from '../domain/outcome'
import type { Stopped } from '../domain/outcome'
import type { SessionLiveness } from '../domain/process-host'
import type { WorkingAgreementRelease, WorkingAgreementReleaseArgs } from '../../types'
import type { EnginePort } from './engine-port'
import { atomicReplace, isConfirmedAbsent, listRecordNames, removeFenced } from './delegation-store'
import { readCommonDir, layerPath, stallPath, noticePath } from './delegation-records'
import type { LayerBucket } from './delegation-records'
import { LostFenceError, UnwrittenError } from './record-paths-pure'
import { probe, probeAll } from './path-probe'
import type { Probed } from './path-probe'
import { mailPath } from './mailbox'
import { setUnitAside, UncertainRetireError } from './retire-checkout'
import type { HeldLock } from './host-lock'
import { UnansweredRenameError } from './host-lock'
import { UnprovenEffectError } from './spawn-effects'
import { isSameHost } from '../domain/process-host'
import { layerHostPath, readLayerHostRecord, readLayerLiveness } from './delegation-host'
import { withSpawnLock } from './spawn-record'
import { deriveSessionId, progressPath, readProgressFile, writeProgress } from './spawn-record'
import type { Progress } from './spawn-record'
import { findUnit, readUnitHost, noUnitHost } from './unit-host'
import { closeWorkspace } from './workspace-close'
import { resolveSpawnedBranch } from './unit-resolver'
import { deleteRemedy } from './decision-branch-pure'
import type { UnitWorkspace } from './unit-host'
import { mailArchivePath, retiredBucket } from './retire-archives'
import type { Archive } from './retire-archives'

/** Why an archive record write did not land as written: unknown when its rename went unanswered, so it may have landed. */
interface ArchiveError { text: string; isUnknown: boolean }

/**
 * What a retirement's removals did: the paths moved or removed, the set-aside copies left behind, and why it stopped, if it did, with
 * whether the move it stopped at may have landed.
 */
interface RemovedRecords { moved: string[]; leftovers: string[]; error?: { isUnknown: boolean; text: string } }

/**
 * Everything a retirement archives and removes for one issue's unit, as read before anything changes, with how many messages its
 * mailbox held unread, read and invalid: the spawn record apart, as it goes last.
 */
export interface RetirementPlan {
  issue: number; branch: string; tip: string; session: string
  workspace: UnitWorkspace | null; worktree: string | null; liveness: SessionLiveness; progress: Progress
  /** Every session whose mirror the core's release drops. */
  sessions: string[]
  boxes: string[]; records: string[]; transcripts: string[]; spawnRecord: string; mail: MailCount
  /** The host's close of the unit's workspace, as the user would run it; null with no workspace. */
  close: string | null
}

/**
 * What a unit leaves outside its checkout, its spawn record and its core records apart, as strict reads find it: the boxes of every
 * address of the issue, its layer records and its transcripts, with every listing that failed, naming what to check.
 */
interface Leftovers { addresses: string[]; boxes: Probed[]; records: Probed[]; transcripts: Probed[]; failures: string[] }

/** How many messages a mailbox holds: unread in new/, read in cur/, and invalid in bad/. */
interface MailCount { unread: BoxCount; read: BoxCount; invalid: BoxCount }

/** A mailbox box's message count, or the cause that left it unknown: a box that cannot be listed is never counted as empty. */
type BoxCount = number | { unknown: string }

/** What the calls of op 6 a retirement made so far removed and left, and how many calls the first answer allows. */
interface Released { removed: string[]; leftovers: string[]; left: string[]; calls: number; bound: number }

/** The mailbox directories a retirement moves into its archive; the sequence file stays, so the address never reuses a number. */
const archivedBoxes = ['new', 'cur', 'bad', 'tmp'] as const

/** What the user does about a session whose liveness is unknown: continuing it records its process again, and an integrated unit needs no retirement. */
const unknownLivenessRemedy = 'continue it in its worktree, or integrate it'

/**
 * Reads what retiring an issue's unit would archive and remove, refusing a unit a retirement already marks, whose work has left its
 * branch, that runs this session, or whose leftovers cannot all be read.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @returns The plan, or why the unit is not retired.
 */
export async function planRetirement(port: EnginePort, issue: number): Promise<Result<RetirementPlan>> {
  const commonRead = await readCommonDir(port)
  // read site: retire.planRetirement.common
  if (commonRead.kind === 'absent') return fail('this session is not in a git repository')
  if (commonRead.kind === 'unreadable') return fail(`${describeReadFailure(commonRead.failure)}; nothing was removed`)
  const common = commonRead.value
  const progress = await settle(readProgressFile(port, common, issue))
  if (!progress.isOk) return fail(`#${issue}'s spawn record ${progressPath(common, issue)} could not be read (${progress.error}), so its unit's session is unknown; nothing was removed`)
  // why: a second retirement would stamp again and set aside what the first already moved, so the user finishes the first by hand.
  if (progress.value.retiring) return fail(`${await describeUnfinished(port, common, issue, progress.value)}\nNothing was changed.`)
  // read site: retire.planRetirement.branch
  // why: a broken binding is what a retirement redoes, so its unit's branch is found from its workspace or name, never refused.
  const found = await resolveSpawnedBranch(port, issue, { isBindingSkipped: true })
  if (found.kind === 'absent') return fail(`#${issue} has no unit branch, so there is nothing to retire`)
  if (found.kind === 'unknown') return fail(`${found.reason}; nothing was removed`)
  const branch = found.value.branch
  const tip = await readGitOutput(port.processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (!tip) return fail(`cannot resolve ${branch}`)
  // why: a unit spawn never started has no recorded or derived session of its own; the sessions of its declaration's succession are its.
  const declared = found.value.how === 'declared' ? await listDeclaredSessions(port, { common, issue, branch }) : null
  if (declared && !declared.isOk) return fail(`${declared.error}; nothing was removed`)
  const { session, sessions, transcribed } = declared?.value ?? { ...await listSessions(common, issue, progress.value), transcribed: undefined }
  const worktree = await findWorktreeRoot(port.processes, branch) ?? null
  const cwd = await resolvePath(port, await port.readCwd())
  if (session === await port.readSessionId() || worktree !== null && isInside(cwd, await resolvePath(port, worktree))) {
    return fail(`this session is #${issue}'s unit, and a session never retires itself`)
  }
  const merged = await findMerge(port, branch, tip)
  if (merged) return fail(`${branch} ${merged}, so its unit is not retired`)
  const host = await readUnitHost(port)
  // read site: retire.planRetirement
  const listed = host ? await settle(findUnit(port, host, issue)) : succeed(undefined)
  if (!listed.isOk) return fail(`${host ? describeReadFailure(host.describeFailure(issue, listed.error)) : listed.error}; nothing was removed`)
  const workspace = listed.value ?? null
  if (workspace && isInside(cwd, await resolvePath(port, workspace.path))) return fail(`this session runs in #${issue}'s workspace, and a session never retires itself`)
  for (const other of sessions.filter(each => each !== session)) {
    // read site: retire.planRetirement.host
    const hosts = await Promise.all([other, session].map(each => readLayerHostRecord(port, each)))
    const unread = hosts.find(read => read.kind === 'unreadable')
    if (unread?.kind === 'unreadable') {
      return fail(`whether #${issue}'s superseded session ${other} runs on its own is unknown: ${describeReadFailure(unread.failure)}; nothing was removed; ${unknownLivenessRemedy}`)
    }
    // why: a session a handoff superseded ran, so its missing record leaves its liveness unknown; the derived session may never have run.
    if (hosts[0]?.kind === 'absent' && progress.value.predecessors?.includes(other)) {
      return fail(`whether #${issue}'s superseded session ${other} runs on its own is unknown, as it has no host record ${layerHostPath(common, other)}; `
        + `nothing was removed; ${unknownLivenessRemedy}`)
    }
    const [own, unit] = hosts.map(read => read.kind === 'found' ? read.value : null)
    // why: a superseded session resumed on its own runs outside the unit's process, so its conversation is in use.
    if (own && await readLayerLiveness(port, other) === 'live' && !(unit && isSameHost(own, unit))) {
      return fail(`#${issue}'s superseded session ${other} runs on its own, in another process than its unit's, so its conversation is not removed; `
        + `nothing was removed; end that session, or check its host record ${layerHostPath(common, other)}`)
    }
  }
  const left = await readLeftovers(port, common, issue, branch, sessions, transcribed)
  if (left.failures[0]) return fail(`${left.failures[0]}; nothing was removed`)
  // why: a path neither proven present nor absent may hold what a later spawn resumes, so no removal starts on doubt.
  const unread = [...left.boxes, ...left.records, ...left.transcripts].find(entry => entry.state === 'unknown')
  if (unread) return fail(`${unread.path} could not be read, so whether the retirement must remove it is unknown; check ${unread.path}; nothing was removed`)
  const paths = (entries: Probed[]): string[] => entries.map(entry => entry.path)
  const stray = await findStrayCheckout(port, issue, worktree, paths(left.transcripts))
  if (stray) return fail(`${stray}, which may hold #${issue}'s uncommitted work; check it out on ${branch} or set it aside by hand; nothing was removed`)
  // why: the core's release runs after the checkout and branch moved, so its refusal, an unreadable core path included, is learnt before anything moves.
  const probed = await port.releaseUnit({ issue, branch, sessions, probe: true })
  if (probed.kind === 'refused') return fail(`the core would refuse to release #${issue}'s records: ${probed.why}`)
  if (probed.kind === 'failed') return fail(`the core could not check #${issue}'s records (${probed.error}); fix that cause and call retire_unit again; nothing was removed`)
  // why: a box no message was ever written to does not exist and counts 0, but a listing that fails without proven absence leaves the count unknown.
  const count = async (box: 'new' | 'cur' | 'bad'): Promise<BoxCount> => {
    const listed = await Promise.all(left.addresses.map(address => settle(listRecordNames(port, mailPath(common, address, box)))))
    const failed = listed.find(each => !each.isOk)
    if (failed && !failed.isOk) return { unknown: failed.error }
    return listed.reduce((sum, each) => sum + (each.isOk ? each.value.filter(name => name.endsWith('.json')).length : 0), 0)
  }
  const liveness = declared ? 'gone' : await readLayerLiveness(port, session)
  return succeed({ issue, branch, tip, session, workspace, close: workspace && host ? host.describeClose(workspace.handle) : null, worktree, liveness, progress: progress.value, sessions,
    boxes: paths(left.boxes), records: paths(left.records), transcripts: paths(left.transcripts), spawnRecord: progressPath(common, issue),
    mail: { unread: await count('new'), read: await count('cur'), invalid: await count('bad') } })
}

/**
 * Lists what a retirement keeps and what it removes, for the user's preview.
 * @param plan - The retirement.
 * @returns The lines, the same for the same plan.
 */
export function describeRetirement(plan: RetirementPlan): string {
  return [
    `Retiring #${plan.issue}'s unit deletes none of its work:`,
    plan.workspace ? `- closes it with \`${plan.close ?? plan.workspace.handle}\` and waits until the unit host no longer lists it`
      : plan.liveness === 'gone' ? '- no session to close: its recorded process has ended'
        : '- its session may still run with no workspace on the unit host to close, so retiring it is refused',
    `- marks its spawn record ${plan.spawnRecord} as retiring, so nothing uses the unit until the retirement ends`,
    `- keeps the tip of ${plan.branch} (${plan.tip.slice(0, 7)}) as refs/${retiredBucket}/${plan.issue}/<timestamp>`,
    plan.worktree ? `- moves worktree ${plan.worktree} aside to ${plan.worktree}.retired-<timestamp>, every file it holds included` : '- no worktree',
    `- deletes branch ${plan.branch} only while it is still at ${plan.tip.slice(0, 7)}`,
    'Then it removes:',
    '- its core records (unit, end, mirrors), released by the core',
    `- ${describeMail(plan.mail)} in its mailbox, moved into the archive`,
    ...plan.records.map(path => `- record ${path}`),
    ...plan.transcripts.map(path => `- transcript ${path}`),
    `- its spawn record ${plan.spawnRecord}, last`,
    `A later spawn ${plan.issue} starts a fresh session.`,
  ].join('\n')
}

/**
 * Retires an issue's unit under the spawn lock without deleting any of its work: closes its session and waits for it to end, re-reads the
 * plan, marks the spawn record as retiring, keeps its tip as a ref, moves its checkout aside and deletes its branch only while unmoved,
 * writes the archive record, then archives its mailbox, removes its records and transcript and, last, its spawn record, and lets the
 * caller record the decision.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param check - Judges the plan read under the lock before anything changes; a failure stops the retirement.
 * @param record - Records the decision once every other step has succeeded, given the held lock as the only thing it writes with, so its
 * writes are fenced or recorded by the hold.
 * @returns What was kept with the commands that resume the work and reclaim its disk; a refusal that removed nothing; or, marked by
 * {@link isStopped}, the step a retirement already under way stopped at, with the steps done and what is left in the order to finish it,
 * a session that did not end after its close included; or an unfinished one, with its check, when an effect cannot be established.
 */
export async function retireUnit(port: EnginePort, issue: number, check: (plan: RetirementPlan) => Result<void>,
  record: (plan: RetirementPlan, archive: Archive, held: HeldLock) => Promise<Result<string>>): Promise<Result<string>> {
  // why: with no unit host nothing can be stopped, so the refusal comes before the spawn lock writes its token.
  const host = await readUnitHost(port)
  if (!host) return fail(`${noUnitHost}, so the unit's session cannot be stopped; nothing was removed`)
  return withSpawnLock(port, async (common, _root, held): Promise<Result<string>> => {
    const plan = await planRetirement(port, issue)
    if (!plan.isOk) return plan
    const judged = check(plan.value)
    if (!judged.isOk) return judged
    const { branch, tip, worktree, workspace } = plan.value
    if (workspace && (worktree === null || await resolvePath(port, workspace.path) !== await resolvePath(port, worktree))) {
      return fail(`#${issue}'s workspace holds ${quoteWord(workspace.path)}, but ${branch} is checked out in ${worktree ? quoteWord(worktree) : 'no worktree'}; nothing was removed`)
    }
    // why: a unit stopped by a dialog before its mod loaded never records its process, so only an ended one proves no session runs.
    if (!workspace && plan.value.liveness !== 'gone') {
      return fail(`#${issue}'s session ${plan.value.liveness === 'live' ? 'still runs' : 'may still run, as no ended process of it is recorded'}, `
        + 'but no workspace of it is found on the unit host to close; nothing was removed')
    }
    if (workspace) {
      const closed = await closeWorkspace(port, { host, common, issue, workspace, origin: 'retire', isRetry: true, held })
      const untouched = 'its checkout, branch and records are untouched'
      // why: the outcome's own wording adds the check and the retry, and /flow retire shares this answer, so neither names a tool here.
      if (closed.kind === 'refused') return fail(`${closed.error}; nothing was removed`)
      if (closed.kind === 'unknown') return unknown(`#${issue}'s workspace close is unconfirmed: ${closed.error}; ${untouched}`, closed.check)
      if (closed.kind === 'stopped') return stopAfter(`#${issue}'s workspace close is unconfirmed since ${closed.since}: ${closed.error}; ${untouched}`)
    }
    // why: once anything changed, a refusal's "nothing was removed" would be false, so the reply names what was done, kept and left.
    const opening = `#${issue}'s retirement: ${workspace ? 'session stopped; ' : ''}`
    const stop = (detail: string): Stopped => stopAfter(`${opening}${detail}`)
    const keptAt = `${worktree ? `checkout kept at ${quoteWord(worktree)} and ` : ''}branch ${branch} kept`
    // why: the plan re-read after the close is the inventory removed, so a record written while the session closed goes too.
    const again = await planRetirement(port, issue)
    if (!again.isOk) return stop(`${keptAt}; re-reading the plan failed: ${again.error}`)
    if (again.value.tip !== tip || again.value.worktree !== worktree) return stop(`${keptAt}; re-reading the plan failed: ${branch} or its worktree changed while the session closed`)
    const stamp = new Date(await port.now()).toISOString().replace(/[-:]|\.\d+/g, '')
    const spawnRecord = progressPath(common, issue)
    const marked: Progress = { ...again.value.progress, retiring: stamp, retiringBranch: branch }
    const markError = await writeProgress(port, common, issue, marked, held, `its retiring mark ${stamp} in`).then(() => null, (error: unknown) => error)
    if (markError instanceof UnwrittenError) {
      return stop(`its retiring mark could not be written to ${spawnRecord} (${formatErrorLine(markError)}), so nothing else changed, and a later spawn resumes its unit as before`)
    }
    if (markError !== null) {
      return unknown(`${opening}whether its retiring mark was written to ${spawnRecord} is unknown (${formatErrorLine(markError)}); nothing else changed`,
        `the retiring key of ${spawnRecord}: with it, a spawn refuses the unit and lists what to finish by hand; without it, a spawn resumes it`)
    }
    const ref = `refs/${retiredBucket}/${issue}/${stamp}`
    // why: a stop the work answers itself never reaches the hold's ledger, so it names the close and the mark here.
    const before = `Already done: ${workspace ? `closed #${issue}'s workspace with \`${plan.value.close ?? workspace.handle}\`; ` : ''}wrote its retiring mark ${stamp} in ${spawnRecord}.`
    const withLeft = async (said: string): Promise<string> => `${said}\n${before}\n${await describeUnfinished(port, common, issue, marked, said.includes(`kept as ${ref}`))}`
    const halt = async (detail: string): Promise<Stopped> => stop(await withLeft(detail))
    // why: written as soon as the checkout has moved, and again for a branch with none, so /flow report lists the retirement whatever step fails next.
    const archivePath = layerPath(common, retiredBucket, `${issue}-${stamp}.json`)
    const writeArchive = async (archive: Archive): Promise<ArchiveError | null> => atomicReplace(port, archivePath, JSON.stringify(archive), undefined, held, `its archive record`).then(() => null, (error: unknown) =>
      error instanceof LostFenceError ? { text: `the archive record ${archivePath} was not written: this process lost the spawn lock before it`, isUnknown: false }
        : error instanceof UnansweredRenameError ? { text: `whether the archive record ${archivePath} was written is unknown: this process lost the spawn lock while it was written`, isUnknown: true }
          : { text: `writing the archive record failed: ${formatError(error)}`, isUnknown: false })
    const moved: { archive?: Archive; error?: ArchiveError | null } = {}
    const aside = await setUnitAside(port.processes, { issue, branch, tip, worktree, stamp }, async checkout => {
      moved.archive = composeArchive(plan.value, ref, checkout, stamp)
      moved.error = await writeArchive(moved.archive)
    }, held).catch((error: unknown) => error instanceof UnprovenEffectError || error instanceof UncertainRetireError ? error.message
      // why: a rejected git call may still have moved the checkout or the branch, so the step is unknown, and the answer lists what is left.
      : `a git call setting its checkout and branch aside failed to answer (${formatErrorLine(error)}), so whether it took effect is unknown`)
    const describeArchive = (archive: Archive, error: ArchiveError | null | undefined): string => `${error?.text ?? 'archive record written'}`
      + `.\nResume the work with: ${archive.restore}${archive.reclaim ? `\nReclaim its disk with: ${archive.reclaim}` : ''}`
    const archiveCheck = `whether ${archivePath} exists`
    if (typeof aside === 'string') {
      return unknown(await withLeft(`${opening}${aside}${moved.archive ? `; ${describeArchive(moved.archive, moved.error)}` : ''}`),
        `\`git worktree list\` and \`git branch --list ${branch}\``)
    }
    const asideText = `${aside.isOk ? aside.value.done.join('; ') : aside.error}${moved.archive ? `; ${describeArchive(moved.archive, moved.error)}` : ''}`
    if (moved.error?.isUnknown) return unknown(await withLeft(`${opening}${asideText}`), archiveCheck)
    if (!aside.isOk) return halt(asideText)
    const archive = moved.archive ?? composeArchive(plan.value, ref, null, stamp)
    const kept = aside.value.done.join('; ')
    const written = moved.archive ? moved.error ?? null : await writeArchive(archive)
    if (written?.isUnknown) return unknown(await withLeft(`${opening}${kept}; ${describeArchive(archive, written)}`), archiveCheck)
    if (written) return halt(`${kept}; ${describeArchive(archive, written)}`)
    const commands = describeArchive(archive, undefined).replace(/^archive record written\.\n/, '')
    // why: the retired session's mail stays readable for the record, but out of the mailbox a respawn reads.
    const target = mailArchivePath(common, archive)
    // why: an incidental write the hold's ledger does not record: creating empty directories is idempotent, no reader treats them as state, and this step settles its own failure.
    const made = await settle(executeProcess(port.processes, ['mkdir', '-p', '--', target, ...[...new Set(again.value.boxes.map(addressOf))].map(address => `${target}/${address}`)]))
    if (!made.isOk || made.value.exitCode !== 0) {
      const why = made.isOk ? made.value.stderr.trim() || `mkdir exited ${made.value.exitCode}` : made.error
      return halt(`${kept}; archive record written; its mail archive directory ${target} could not be created (${why}), so nothing was moved or removed\n${commands}`)
    }
    // why: the core's records go first and through the core, one per call, each call fenced by the spawn lock here, as the core names no lock.
    const released = await releaseFenced(port, held, { issue, branch, sessions: again.value.sessions })
    const describeLeftovers = (paths: string[]): string => paths.length ? `; remove by hand the set-aside copies it could not delete: ${paths.map(quoteWord).join(' ')}` : ''
    if (released.kind !== 'released') {
      const detail = `${kept}; archive record written; ${released.kind === 'stopped'
        ? `releasing its core records stopped: ${released.text}; it removed ${released.removed.map(quoteWord).join(' ') || 'nothing'}${describeLeftovers(released.leftovers)}; remove by hand, in this order: ${released.left.map(quoteWord).join(' ')}`
        : `its core records were not released: ${released.kind === 'refused' ? released.why : 'it answered a probe, removing nothing'}`}\n${commands}`
      return released.kind === 'stopped' && released.stop === 'unknown' ? unknown(await withLeft(`${opening}${detail}`), `whether ${released.path} is still there`) : halt(detail)
    }
    const removed = await removeLeftovers(port, again.value, target, held)
    if (removed.error) {
      const done = removed.moved.length ? `moved or removed ${removed.moved.map(quoteWord).join(' ')}` : 'moved and removed nothing'
      const detail = `${kept}; archive record written; removing its mailbox, records and transcript failed: ${removed.error.text}; it ${done}${describeLeftovers([...released.leftovers, ...removed.leftovers])}\n${commands}`
      return removed.error.isUnknown ? unknown(await withLeft(`${opening}${detail}`), 'the path it names, as the list below finds it') : halt(detail)
    }
    // why: the archive lists what the core released once every other removal is done, so a stop before it leaves the first archive as written.
    const listed = await writeArchive({ ...archive, released: released.removed })
    if (listed?.isUnknown) return unknown(await withLeft(`${opening}${kept}; its mailbox, records and transcript removed${describeLeftovers([...released.leftovers, ...removed.leftovers])}; ${describeArchive(archive, listed)}`), archiveCheck)
    if (listed) return halt(`${kept}; its mailbox, records and transcript removed${describeLeftovers([...released.leftovers, ...removed.leftovers])}; ${describeArchive(archive, listed)}`)
    // why: the mark goes last, so whatever stops before it leaves a unit every path refuses until the user finishes it.
    const last = await removeFenced(port, held, [spawnRecord])
    const leftovers = describeLeftovers([...released.leftovers, ...removed.leftovers, ...last.leftovers])
    const cleared = `${kept}; archive record written; its mailbox, records and transcript removed${leftovers}`
    if (last.error?.kind === 'unknown') {
      return unknown(await withLeft(`${opening}${cleared}; ${describeFenceError(null, spawnRecord, held, last.error)}\n${commands}`),
        `whether ${spawnRecord} is still there: remove it, last, if it is`)
    }
    if (last.error) return halt(`${cleared}; ${describeFenceError(null, spawnRecord, held, last.error)}\n${commands}`)
    const recorded = await record(plan.value, archive, held)
    if (!recorded.isOk) return stop(`${cleared}; recording the decision failed: ${recorded.error}\n${commands}`)
    return succeed([`Retired #${issue}'s unit (${branch}): ${kept}${leftovers}.`, `Resume the work with: ${archive.restore}`,
      ...archive.reclaim ? [`Reclaim its disk with: ${archive.reclaim}`] : [], ...recorded.value ? [recorded.value] : [],
      `A later spawn ${issue} starts a fresh session.`].join('\n'))
  }, '; nothing was removed')
}

/**
 * Words what a marked retirement left, as strict reads find it now, in the order to finish it by hand: the checkout, the branch, the tip
 * ref, the mailbox's boxes, the records and transcripts, and the spawn record last. A path whose presence cannot be read is named with
 * what to check. Every stop after the mark, the second retirement's refusal and the refusals of spawn and escalation answer with it.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param progress - The unit's spawn record, which carries the mark.
 * @param isNamedKept - Whether the answer it joins already named the tip ref kept, so an unlisted one is never said to be unwritten.
 * @returns The text, its first line naming the retirement's stamp and its archive record, or that none was written.
 */
export async function describeUnfinished(port: EnginePort, common: string, issue: number, progress: Progress, isNamedKept = false): Promise<string> {
  const stamp = progress.retiring ?? ''
  const branch = progress.retiringBranch ?? ''
  const ref = `refs/${retiredBucket}/${issue}/${stamp}`
  const archivePath = layerPath(common, retiredBucket, `${issue}-${stamp}.json`)
  const spawnRecord = progressPath(common, issue)
  const unread = (path: string): string => `${path} could not be read; check ${path}`
  const [archived, branchRef, tipRef, worktrees, spawnFile] = await Promise.all([probe(port, archivePath, isConfirmedAbsent), readExactRef(port.processes, `refs/heads/${branch}`),
    readExactRef(port.processes, ref), listWorktrees(port.processes), probe(port, spawnRecord, isConfirmedAbsent)])
  const notes = [archived === null ? 'no archive record of it was written' : archived.state === 'present' ? `its archive record is ${archivePath}` : unread(archivePath)]
  const steps: string[] = []
  if (!worktrees.isOk) steps.push(`the checkouts could not be read (${worktrees.error}); check \`git worktree list\``)
  else {
    const aside = worktrees.value.find(each => each.root.endsWith(`.retired-${stamp}`))
    const onBranch = worktrees.value.find(each => each.branch === `refs/heads/${branch}`)
    if (onBranch && onBranch !== aside) {
      const target = `${onBranch.root}.retired-${stamp}`
      steps.push(`move checkout ${quoteWord(onBranch.root)} aside: \`git worktree move ${quoteWord(onBranch.root)} ${quoteWord(target)}\`, `
        + `then detach its HEAD: \`git -C ${quoteWord(target)} update-ref --no-deref HEAD ${onBranch.head}\``)
    } else if (onBranch) steps.push(`detach checkout ${quoteWord(onBranch.root)}, still on ${branch}: \`git -C ${quoteWord(onBranch.root)} update-ref --no-deref HEAD ${onBranch.head}\``)
    else if (aside) notes.push(`its checkout is kept at ${quoteWord(aside.root)}`)
  }
  if (branchRef.kind === 'unreadable') steps.push(`branch ${branch} could not be read (${describeReadFailure(branchRef.failure)})`)
  if (tipRef.kind === 'unreadable') steps.push(`the tip ref ${ref} could not be read (${describeReadFailure(tipRef.failure)})`)
  // why: a branch moved past its kept tip holds commits no ref keeps, so its own tip is kept too before it is deleted; an unread tip ref deletes nothing.
  if (branchRef.kind === 'found' && tipRef.kind !== 'unreadable') {
    const tip = branchRef.value.object
    const keep = tipRef.kind === 'absent' ? ref : tipRef.value.object === tip ? null : `${ref}-moved`
    steps.push(`${keep ? `keep the tip of ${branch}${keep === ref ? '' : `, moved past ${tipRef.kind === 'found' ? tipRef.value.object : ''}`} as ${keep}: `
      + `\`git update-ref ${keep} ${tip} ''\`, then ` : ''}delete branch ${branch}: \`git update-ref -d refs/heads/${branch} ${tip}\``)
  }
  if (tipRef.kind === 'found') notes.push(`its tip is kept as ${ref}`)
  else if (tipRef.kind === 'absent' && isNamedKept) {
    notes.push(`${ref}, read back above as its kept tip, is no longer listed by \`git for-each-ref ${ref}\`; while it stays unlisted, its tip is only in its checkout's HEAD, so keep that before you delete the checkout`)
  } else if (tipRef.kind === 'absent' && branchRef.kind === 'absent') notes.push(`no tip ref ${ref} was written and branch ${branch} is gone, so its tip is only in its checkout's HEAD`)
  const left = await readLeftovers(port, common, issue, branch, (await listSessions(common, issue, progress)).sessions)
  const target = layerPath(common, retiredBucket, `${issue}-${stamp}-mail`)
  steps.push(...left.failures, ...left.boxes.map(box => {
    if (box.state === 'unknown') return unread(box.path)
    const into = `${target}/${addressOf(box.path)}`
    return `move mailbox box ${box.path} into ${into}: \`mkdir -p ${quoteWord(into)} && mv ${quoteWord(box.path)} ${quoteWord(into)}/\``
  }),
  ...[...left.records, ...left.transcripts].map(entry => entry.state === 'unknown' ? unread(entry.path) : `remove ${entry.path}`))
  if (spawnFile?.state === 'present') steps.push(`last, remove the spawn record ${spawnRecord}`)
  else if (spawnFile) steps.push(`${unread(spawnRecord)}, and remove it last`)
  return [`retirement ${stamp} of #${issue}'s unit is unfinished (branch ${branch}): ${notes.join('; ')}. Finish it by hand, in this order, the spawn record last:`,
    ...steps.map((step, index) => `${index + 1}. ${step}`)].join('\n')
}

/**
 * Names the sessions a unit's records and transcripts belong to: the recorded one, the derived one a later spawn would start, and those
 * handoffs superseded.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param progress - The unit's spawn record.
 * @returns The unit's session and every session to clean up after it.
 */
async function listSessions(common: string, issue: number, progress: Progress): Promise<{ session: string; sessions: string[] }> {
  // why: the record names the session that runs the unit, a handoff's included; with no session recorded, the derived one is where a spawn would have started it.
  const derived = await deriveSessionId(common, issue)
  const session = progress.sessionId ?? derived
  // why: a later spawn starts the derived session again, so its conversation and records go too, or it would be resumed; so do those of superseded sessions.
  return { session, sessions: [...new Set([session, derived, ...progress.predecessors ?? []])] }
}

/**
 * Names the sessions of a unit spawn never started: the members of its declaration's succession, each proven ended, and the derived session
 * a later spawn would start, whose transcript alone goes, as the members' own conversations are kept.
 * @param port - The engine calls.
 * @param unit - The git common directory, the issue and its unit branch.
 * @param unit.common - The git common directory.
 * @param unit.issue - The issue number.
 * @param unit.branch - The unit branch.
 * @returns The unit's session, every session to clean up after it and those whose transcripts go, or why it is not retired.
 */
async function listDeclaredSessions(port: EnginePort, unit: { common: string; issue: number; branch: string }):
Promise<Result<{ session: string; sessions: string[]; transcribed: string[] }>> {
  const { common, issue, branch } = unit
  const onBranch = (await port.readFlow({ form: 'branch', branch, fields: ['released'] })).branch
  if (!onBranch || onBranch.kind === 'unreadable') return fail(`the declaration records cannot be read (${onBranch?.why ?? 'the core gave no answer'})`)
  // why: retiring removes every declaration on the branch and its sessions' mirrors, so another issue's unit there would lose its records.
  const others = onBranch.kind === 'found' ? onBranch.value.declarations.filter(each => !each.identity.issues.includes(issue)) : []
  if (others.length) {
    // why: a frozen or landed unit has no work left to continue, so only integrating the branch or deleting it frees the retired issue's records.
    const next = others.every(each => each.released) ? `integrate ${branch}, or ${deleteRemedy(branch)}` : 'continue it in its worktree, or integrate it'
    return fail(`${branch} also holds the declared unit of ${[...new Set(others.flatMap(each => each.identity.issues))].map(each => `#${each}`).join(', ')}, `
      + `whose records a retirement of #${issue} would remove: ${next}`)
  }
  const read = (await port.readFlow({ form: 'issue', issue, resolved: { kind: 'found', value: { branch, session: null, isSpawned: false } }, fields: ['unit.succession'] }))['unit.succession']
  if (!read || read.kind === 'unreadable') return fail(`#${issue}'s records cannot be listed: ${read?.why ?? 'the core gave no answer'}`)
  const succession = read.kind === 'found' ? read.value : null
  if (succession?.kind === 'invalid') return fail(`#${issue}'s unit succession is invalid: ${succession.reason ?? 'unknown'}`)
  const members = (succession?.members ?? []).map(each => each.id)
  for (const member of members) {
    const liveness = await readLayerLiveness(port, member)
    if (liveness === 'live') return fail(`#${issue}'s declaring session ${member} still runs: end that session first`)
    const host = layerHostPath(common, member)
    if (liveness !== 'gone') {
      return fail(`whether #${issue}'s declaring session ${member} ended is unknown, as its host record ${host} records no ended process; `
        + unknownLivenessRemedy)
    }
  }
  const derived = await deriveSessionId(common, issue)
  return succeed({ session: succession?.head?.id ?? derived, sessions: [...new Set([...members, derived])], transcribed: [derived] })
}

/**
 * Reads, strictly, what a unit leaves outside its checkout apart from its spawn record and its core records, which the core's release
 * drops: each mailbox box, each layer record and each transcript not proven absent.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param issue - The issue number.
 * @param branch - The unit branch.
 * @param sessions - The unit's sessions.
 * @param transcribed - The sessions whose transcripts go, every one of them unless given.
 * @returns The leftovers, with each listing that failed.
 */
async function readLeftovers(port: EnginePort, common: string, issue: number, branch: string, sessions: string[], transcribed = sessions): Promise<Leftovers> {
  const failures: string[] = []
  const directory = await port.readClaudeDir()
  if (!directory) failures.push('neither CLAUDE_CONFIG_DIR nor HOME is set, so the unit\'s transcript cannot be found, and a kept transcript would make the next spawn resume it')
  const projects = `${directory ?? ''}/projects`
  const listed = directory ? await settle(listRecordNames(port, projects)) : succeed([])
  if (!listed.isOk) failures.push(`the transcript directory ${projects} could not be listed (${listed.error}); check \`ls ${projects}\``)
  const delegated = await listBranchRecords(port, common, 'delegated', branch)
  if (!delegated.isOk) failures.push(delegated.error)
  const transcripts = (listed.isOk ? listed.value : []).flatMap(name => transcribed.flatMap(session => [`${projects}/${name}/${session}.jsonl`, `${projects}/${name}/${session}`]))
  // why: every lifetime's address of the issue is found by the listing, so a record without an epoch hides no boxes.
  const bucketPath = layerPath(common, 'mail')
  const mailboxes = await settle(listRecordNames(port, bucketPath))
  if (!mailboxes.isOk) failures.push(`the mail bucket ${bucketPath} could not be listed (${mailboxes.error}); check \`ls ${bucketPath}\``)
  const addresses = (mailboxes.isOk ? mailboxes.value : []).filter(name => parseUnitAddress(name)?.issue === issue).sort()
  return { failures, addresses,
    boxes: await probeAll(port, addresses.flatMap(address => archivedBoxes.map(box => mailPath(common, address, box))), isConfirmedAbsent),
    records: [...delegated.isOk ? delegated.value : [], ...await probeAll(port, [noticePath(common, branch), stallPath(common, issue)], isConfirmedAbsent)],
    transcripts: await probeAll(port, transcripts, isConfirmedAbsent) }
}

/**
 * Names the mailbox a box path is in.
 * @param box - A box's path, `<mail bucket>/<address>/<box>`.
 * @returns The address.
 */
function addressOf(box: string): string {
  return box.split('/').at(-2) ?? ''
}

/**
 * Writes a retirement's archive record: the kept ref and checkout with the commands that resume the work and reclaim the checkout.
 * @param plan - The retirement.
 * @param ref - The ref holding the branch tip.
 * @param checkout - The checkout moved aside, or null when the branch had none.
 * @param stamp - The retirement's stamp.
 * @returns The archive.
 */
function composeArchive(plan: RetirementPlan, ref: string, checkout: string | null, stamp: string): Archive {
  // why: the unit's own branch name goes to the respawned unit, so the resumed work takes one no unit lookup matches: its last segment, the stamp, has no `-`, and the `restored/` prefix never clashes with the kept ref `refs/retired/...`.
  const free = quoteWord(`restored/${plan.issue}/${stamp}`)
  return { v: 1, issue: plan.issue, branch: plan.branch, ref, checkout,
    restore: checkout ? `git -C ${quoteWord(checkout)} switch -c ${free}` : `git branch ${free} ${quoteWord(ref)}`,
    reclaim: checkout ? `git worktree remove --force ${quoteWord(checkout)}` : null }
}

/**
 * Resolves a path as the filesystem reads it, so two spellings of one checkout compare equal.
 * @param port - The engine calls.
 * @param path - The path.
 * @returns The canonical path, or the path itself when it cannot be resolved.
 */
async function resolvePath(port: EnginePort, path: string): Promise<string> {
  const resolved = await executeProcess(port.processes, ['realpath', '-m', '--', path]).catch(() => null)
  return resolved?.exitCode === 0 && resolved.stdout.trim() ? resolved.stdout.trim() : path
}

/**
 * Tells whether a directory is a checkout or lies under it.
 * @param directory - The resolved directory.
 * @param checkout - The resolved checkout.
 * @returns Whether the directory is inside the checkout.
 */
function isInside(directory: string, checkout: string): boolean {
  return directory === checkout || directory.startsWith(`${checkout}/`)
}

/**
 * Finds a checkout that may hold a unit's work outside its branch's worktree: the one its session worked in, which its transcript's
 * directory names, when it is no longer the branch's worktree, on whatever branch or commit. Only when no transcript identifies that
 * checkout and the branch has no worktree, any linked checkout with a detached HEAD, as a rebase, a bisect or a checkout of an older commit
 * leaves it, may be the unit's; checkouts earlier retirements set aside are left out.
 * @param port - The engine calls.
 * @param issue - The issue number.
 * @param worktree - The branch's worktree, or null when it has none.
 * @param transcripts - The unit session's transcript paths.
 * @returns Why retiring is unsafe, naming the checkout, or null when no such checkout exists.
 */
async function findStrayCheckout(port: EnginePort, issue: number, worktree: string | null, transcripts: string[]): Promise<string | null> {
  const worktrees = await readWorktrees(port.processes)
  if (!worktrees) return 'the worktrees cannot be listed, so a checkout of the unit cannot be ruled out'
  // why: Claude Code files a session's transcript under its working directory with every other character than a letter or digit as `-`.
  const sessionDirectories = transcripts.map(path => path.split('/').at(-2))
  const listed = worktrees.filter(each => !/\.retired-\d{8}T\d{6}Z$/.test(each.root))
  const describe = (each: (typeof listed)[number]): string => each.branch ? `on ${each.branch.replace(/^refs\/heads\//, '')}` : `detached at ${each.head.slice(0, 7)}`
  const own = listed.find(each => sessionDirectories.includes(each.root.replace(/[^A-Za-z0-9]/g, '-')))
  if (own) return own.root === worktree ? null : `the checkout at ${quoteWord(own.root)} #${issue}'s session worked in is ${describe(own)}`
  // why: a long working directory gets a shortened transcript directory, so a checkout no transcript names may still be the unit's.
  const detached = worktree === null ? listed.slice(1).find(each => !each.branch) : undefined
  return detached ? `the checkout at ${quoteWord(detached.root)} is ${describe(detached)}` : null
}

/**
 * Words what a retirement drops from the unit's mailbox, naming each box whose count is unknown rather than counting it.
 * @param mail - The mailbox's counts.
 * @returns Such as `2 unread, 5 read and 0 invalid message(s)`, or `2 unread and 0 invalid message(s); the count of cur messages is unknown (<cause>)`.
 */
export function describeMail(mail: MailCount): string {
  const boxes = [{ box: 'new', label: 'unread', count: mail.unread }, { box: 'cur', label: 'read', count: mail.read }, { box: 'bad', label: 'invalid', count: mail.invalid }]
  const counted = boxes.flatMap(({ label, count }) => typeof count === 'number' ? [`${count} ${label}`] : [])
  const doubts = boxes.flatMap(({ box, count }) => typeof count === 'number' ? [] : [`the count of ${box} messages is unknown (${count.unknown})`])
  const listed = counted.length > 1 ? `${counted.slice(0, -1).join(', ')} and ${counted.at(-1) ?? ''}` : counted[0]
  return [...listed ? [`${listed} message(s)`] : [], ...doubts].join('; ')
}

/**
 * Tells whether a unit's work has left its branch: a pull request from it, or its moved tip inside another local branch.
 * @param port - The engine calls.
 * @param branch - The unit branch.
 * @param tip - Its tip.
 * @returns How the branch is merged, or undefined when it is not.
 */
async function findMerge(port: EnginePort, branch: string, tip: string): Promise<string | undefined> {
  const prs = await listPullRequests(port.processes, branch)
  if (!prs.isOk) return `cannot be told apart from a branch with a PR (${prs.error})`
  if (prs.value[0]) return `has PR ${prs.value[0].url}`
  // read site: retire.findMerge.moved
  const moved = await hasMovedSinceCut(port.processes, branch)
  if (!moved.isOk) return `cannot be checked against the other branches (${moved.error})`
  if (!moved.value) return undefined
  const tips = await readLocalBranchTips(port.processes)
  if (!tips) return 'cannot be checked against the other branches'
  // read site: retire.findMerge
  for (const other of tips.keys()) {
    if (other === branch) continue
    const merged = await judgeAncestry(port.processes, tip, `refs/heads/${other}`)
    if (merged.kind === 'unreadable') return `cannot be checked against the other branches (${describeReadFailure(merged.failure)})`
    if (merged.kind === 'yes') return `is merged into ${other}`
  }
  return undefined
}

/**
 * Removes what a unit leaves outside its checkout once the checkout is set aside, its spawn record apart, every move done by the spawn
 * lock's holder so none lands once the lock is lost: its mailbox's boxes move into the archive, then its records and transcript are
 * renamed aside and removed.
 * @param port - The engine calls.
 * @param plan - The retirement, as re-read after the session closed.
 * @param target - The directory the boxes move into.
 * @param held - The held spawn lock.
 * @returns What it moved or removed, the set-aside copies left behind, and why it stopped, if it did.
 */
async function removeLeftovers(port: EnginePort, plan: RetirementPlan, target: string, held: HeldLock): Promise<RemovedRecords> {
  const moved: string[] = []
  for (const source of plan.boxes) {
    const failure = await held.rename(source, `${target}/${addressOf(source)}/${source.slice(source.lastIndexOf('/') + 1)}`).then(() => null, (error: unknown) => error)
    if (failure !== null) return { moved, leftovers: [], error: { isUnknown: failure instanceof UnansweredRenameError, text: describeFenceError(failure, source, held) } }
    moved.push(source)
  }
  const removal = await removeFenced(port, held, [...plan.records, ...plan.transcripts])
  const error = removal.error ? { isUnknown: removal.error.kind === 'unknown', text: describeFenceError(null, removal.error.path, held, removal.error) } : undefined
  return { moved: [...moved, ...removal.removed], leftovers: removal.leftovers, ...error ? { error } : {} }
}

/**
 * Words why a fenced move of a path stopped: the lock lost before it, so it is in place; the holder gone before it answered, so where the
 * path is is unknown; or the move's own failure.
 * @param error - The move's rejection, or null when a removal already classified it.
 * @param path - The path.
 * @param held - The held lock.
 * @param classified - The removal's own classification, when it made one.
 * @returns The clause.
 */
function describeFenceError(error: unknown, path: string, held: HeldLock, classified?: { kind: 'lost' | 'unknown' | 'failed'; text: string }): string {
  const kind = classified?.kind ?? (error instanceof UnansweredRenameError ? 'unknown' : held.lost.aborted ? 'lost' : 'failed')
  if (kind === 'lost') return `this process lost the spawn lock before ${path} was moved, so it is still in place`
  if (kind === 'unknown') return `this process lost the spawn lock while ${path} was moved, so whether it is still in place is unknown`
  return `cannot move ${path}: ${classified?.text ?? formatError(error)}`
}

/**
 * Drives op 6 one move per call, checking the spawn lock before each, so no core record moves once the lock is lost; the first answer
 * bounds the calls, and a call that moves nothing stops the drive.
 * @param port - The engine calls.
 * @param held - The held spawn lock.
 * @param args - Op 6's call, without its `max`.
 * @param done - What the earlier calls removed and left.
 * @returns Released once a call leaves nothing; else the refusal before any move, or the stop, with what every call removed.
 */
async function releaseFenced(port: EnginePort, held: HeldLock, args: WorkingAgreementReleaseArgs,
  done: Released = { removed: [], leftovers: [], left: [], calls: 0, bound: Infinity }): Promise<WorkingAgreementRelease> {
  const next = done.left[0] ?? ''
  const stopped = (text: string): Extract<WorkingAgreementRelease, { kind: 'stopped' }> => ({ kind: 'stopped', removed: done.removed, leftovers: done.leftovers, path: next, left: done.left, stop: 'failed', text })
  // why: the core names no lock, so the hold is checked here before each call, as a bracketed host effect checks it.
  if (held.lost.aborted || !await held.ping()) {
    return done.calls ? stopped(`this process lost the spawn lock before ${next} was moved, so it is still in place`)
      : { kind: 'refused', why: 'this process lost the spawn lock before the core released anything; nothing was removed' }
  }
  if (done.calls >= done.bound) return stopped(`the core still lists ${done.left.length} paths to remove after ${done.calls} calls, the most its first answer allows`)
  const answer = await port.releaseUnit({ ...args, max: 1 }).catch((error: unknown) => ({ kind: 'failed' as const, error: formatErrorLine(error) }))
  if (answer.kind === 'failed') {
    if (!done.calls) throw new Error(`the core's release call failed (${answer.error}), and the core may have removed the first of its records`)
    return { ...stopped(`the core's release call failed (${answer.error}), so whether ${next} is still in place is unknown`), stop: 'unknown' }
  }
  if (answer.kind === 'clear') return answer
  if (answer.kind === 'refused') return done.calls ? stopped(`the core refused the rest: ${answer.why.replace(/; nothing was removed$/, '')}`) : answer
  const removed = [...done.removed, ...answer.removed]
  const leftovers = [...done.leftovers, ...answer.leftovers]
  if (answer.kind === 'stopped') return { ...answer, removed, leftovers }
  if (!answer.left.length) return { kind: 'released', removed, leftovers, left: [] }
  if (!answer.removed.length) return { ...stopped(`the core moved nothing while ${answer.left[0]} is left; check ${answer.left[0]}`), path: answer.left[0] ?? '', left: answer.left, removed, leftovers }
  return releaseFenced(port, held, args, { removed, leftovers, left: answer.left, calls: done.calls + 1, bound: done.calls ? done.bound : answer.left.length + 1 })
}

/**
 * Lists, strictly, the records of a bucket that name a branch.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param name - The bucket.
 * @param branch - The branch.
 * @returns Each record naming the branch, and each one that cannot be read as unknown; a failure naming the bucket when it cannot be listed.
 */
async function listBranchRecords(port: EnginePort, common: string, name: LayerBucket, branch: string): Promise<Result<Probed[]>> {
  const directory = layerPath(common, name)
  const listed = await settle(listRecordNames(port, directory))
  if (!listed.isOk) return fail(`the ${name} records in ${directory} could not be listed (${listed.error}); check \`ls ${directory}\``)
  const named = await Promise.all(listed.value.filter(entry => entry.endsWith('.json')).map(async (entry): Promise<Probed[]> => {
    const path = `${directory}/${entry}`
    // why: a record that cannot be read may be this branch's, so it is unknown, and no removal starts on doubt.
    const read = await readRecordFile(port.files, path, `${name} record`, value => isRecord(value) ? succeed(value) : fail('it is not an object'))
    if (read.kind === 'unreadable') return [{ path, state: 'unknown' }]
    return read.kind === 'found' && read.value.branch === branch ? [{ path, state: 'present' }] : []
  }))
  return succeed(named.flat())
}
