import { isAbsent, removeFile } from '../lib/files'
import { isRecord } from '../lib/guards'
import { readJsonFile } from '../lib/json'
import { matchRead } from '../lib/read'
import { readLocalBranches } from '../lib/git'
import type { GitState } from '../lib/git'
import { readIssue } from '../lib/github'
import type { PullRequestCandidate } from '../lib/github'
import { hasExitedZero } from '../lib/process'
import { fail, settle } from '../lib/result'
import type { Result } from '../lib/result'
import type { Identity, UnitEntry, UnitRecord } from '../domain/records'
import { isChildUnit, isUnitOnBase } from '../domain/step-states'
import { describeReadFailure } from '../domain/read-direction'
import { bestEffort, logFailure } from './best-effort'
import type { EnginePort } from './engine-port'
import { createReadPort } from './read-port'
import { sweepBucket } from './record-store'
import { deleteDeclaration, readDeclarations } from './record-declarations'
import { readMirrors, readSession, updateSession } from './session-records'
import { deleteObservedEnds } from './observed-ends'
import { readCommonDir, recordBuckets, recordsPath } from './record-paths'
import { sameIdentity } from '../domain/records'
import { pruneSessionHosts } from './session-host'
import { sweepMailStaging } from './mailbox'
import { sessionMemory } from './session-memory'
import { readGit } from './repository'
import { readGithubStatus } from './github-sync'
import { examineCandidates, readCandidates, readConclusion } from './unit-github'
import { knownEnd, readChildEnd } from './child-end'
import { readUnitSlice } from './unit-slice'
import { temporaryExpiryMs, tickMs } from './timing'
import { pruneGateClaims } from './gate-record'

/** The records one sweep judges: every chat's unit entries and every declaration on disk. */
interface Sweep { git: GitState; entries: UnitEntry[]; declarations: UnitRecord[] }

/** What a rule removes: the entries it matches, and the identities whose declaration goes once none of their entries remains. */
interface Removal { isEntryRemoved: (entry: UnitEntry) => boolean; isDeclarationRemoved: (identity: Identity) => boolean }

/** Judges the sweep from fresh reads, answering null when any of them fails so the whole pass removes nothing. */
type PruningRule = (port: EnginePort, sweep: Sweep) => Promise<Removal | null>

/** The rules of a sweep; a record goes when any of them removes it. */
const pruningRules: PruningRule[] = [judgeConcluded, judgeRetired]

/**
 * Prunes the records the pruning rules remove, then orphan files, only after every read of the sweep succeeds.
 * Other chats' records are only ever deleted whole, and when they hold no unit only once expired; a mixed record remains untouched.
 * @param engine - The engine calls.
 * @returns Once the removed records and orphan files are pruned.
 */
export async function pruneRecords(engine: EnginePort): Promise<void> {
  // why: a claim outlives its gate only when its record was removed by hand, which needs no GitHub fact, so it is swept before any return below.
  await pruneGateClaims(engine)
  const port = createReadPort(engine)
  const gitRead = await readGit(port)
  // read site: pruning.pruneRecords.root
  if (gitRead.kind === 'unreadable') return logFailure(port, 'record pruning', fail(describeReadFailure(gitRead.failure)))
  if (gitRead.kind === 'absent' || await readGithubStatus(port, true) !== 'connected') return
  const git = gitRead.value
  // read site: pruning.pruneRecords
  // why: a mirror skipped would make the declarations only it holds look unheld, so an unreadable one prunes nothing.
  const read = await readMirrors(port)
  if (read.kind !== 'found') return
  const mirrors = read.value
  // why: a failed listing must not read as no declarations.
  const declarations = await readDeclarations(port).catch(() => null)
  if (!declarations) return
  const entries = mirrors.flatMap(mirror => mirror.session.units)
  const removals = await Promise.all(pruningRules.map(rule => rule(port, { git, entries, declarations })))
  if (removals.some(removal => removal === null)) return
  const isRemoved = (entry: UnitEntry): boolean => removals.some(removal => removal?.isEntryRemoved(entry))
  const session = await readSession(port)
  const own = mirrors.find(mirror => mirror.session.sessionId === session.sessionId)?.session.units ?? []
  if (own.some(isRemoved)) await updateSession(port, current => current.units.some(isRemoved) ? { ...current, units: current.units.filter(unit => !isRemoved(unit)) } : null)
  const expiry = await port.now() - temporaryExpiryMs
  for (const mirror of mirrors.filter(mirror => mirror.session.sessionId !== session.sessionId)) {
    // why: A mirror with no unit holds nothing a rule judged delivered, so it may still be a live flowless chat's until it outlives the expiry of a crashed session's temporary files.
    const isGone = mirror.session.units.length > 0 ? mirror.session.units.every(isRemoved) : mirror.mtimeMs !== null && mirror.mtimeMs < expiry
    if (!isGone) continue
    logFailure(port, 'session mirror delete', hasExitedZero(await removeFile(port.processes, mirror.path)))
    // why: the revision beside a mirror shares its name, so it goes with it.
    const revision = mirror.path.replace(/\.json$/, '.rev')
    if (await port.files.exists(revision).catch(() => false)) logFailure(port, 'session mirror revision delete', hasExitedZero(await removeFile(port.processes, revision)))
  }
  for (const identity of listIdentities([...entries, ...declarations])) {
    const isDeclarationRemoved = removals.some(removal => removal?.isDeclarationRemoved(identity))
    if (isDeclarationRemoved && !entries.some(entry => sameIdentity(entry.identity, identity) && !isRemoved(entry))) {
      await bestEffort(port, 'declaration delete', () => deleteDeclaration(port, identity), undefined)
    }
  }
  await bestEffort(port, 'file prune', () => pruneFiles(port), undefined)
}

/**
 * Removes concluded entries: a merged PR delivered their lifetime. A child is concluded only by a PR into the default
 * branch whose head contains its slice end, so a stranded child, whose parent was delivered without it, is never removed here.
 * @param port - The engine calls.
 * @param sweep - The records the sweep judges.
 * @returns The concluded entries and their declarations, or null when a PR read, a comparison or a child's slice read fails.
 */
async function judgeConcluded(port: EnginePort, { git, entries, declarations }: Sweep): Promise<Removal | null> {
  const isChild = (unit: UnitEntry): boolean => isChildUnit(unit, git.base,
    declarations.find(declaration => sameIdentity(declaration.identity, unit.identity))?.flow === 'close-out')
  // why: Every read here is forced, so listing a parent once per child would cost one GitHub call per sibling.
  const branches = [...new Set(entries.flatMap(unit => [unit.identity.branch, ...(isChild(unit) && unit.baseBranch ? [unit.baseBranch] : [])]))]
  const candidates = new Map(await Promise.all(branches.map(async branch => [branch, await readCandidates(port, branch, false, true)] as const)))
  if ([...candidates.values()].some(read => !read.isOk)) return null
  const local = entries.some(isChild) ? await readLocalBranches(port.processes) : null
  const judgements = await Promise.all(entries.map(async unit => {
    const read = (branch: string): Result<PullRequestCandidate[]> => candidates.get(branch) ?? fail(`${branch} not read`)
    const examined = examineCandidates(read(unit.identity.branch), isChild(unit) && unit.baseBranch ? read(unit.baseBranch) : null)
    if (!examined.isOk) return null
    // why: A deleted child branch is judged on its observed end, and one never observed keeps the child; a slice or end that fails to read is a failed read.
    // read site: pruning.judgeConcluded
    const end = isChild(unit) ? await readChildEnd(port, unit.identity, unit, await readUnitSlice(port, unit.identity, unit, git), local) : null
    if (end && !end.isOk) return null
    const conclusion = await readConclusion(port, unit.identity, unit, examined.value, git.base, isChild(unit), end ? knownEnd(end.value) : null)
    return conclusion.isOk ? { unit, isConcluded: !!conclusion.value } : null
  }))
  if (judgements.some(judgement => judgement === null)) return null
  // why: the session's own entries are re-read fresh, so an entry is matched by its identity and lifetime.
  const isConcluded = (unit: UnitEntry): boolean => judgements.some(judgement => judgement?.isConcluded
    && sameIdentity(judgement.unit.identity, unit.identity) && judgement.unit.generation === unit.generation)
  return { isEntryRemoved: isConcluded, isDeclarationRemoved: identity => entries.some(entry => isConcluded(entry) && sameIdentity(entry.identity, identity)) }
}

/**
 * Retires units whose declared issues are all closed and whose work can no longer continue: no local branch carries
 * them, or they sit on the default branch outside Follow-up. Every lifetime of a retired identity goes with its declaration.
 * @param port - The engine calls.
 * @param sweep - The records the sweep judges.
 * @returns The retired identities, or null when the branch listing or an issue read fails.
 */
async function judgeRetired(port: EnginePort, { git, entries, declarations }: Sweep): Promise<Removal | null> {
  const branches = await readLocalBranches(port.processes)
  if (!branches) return null
  // why: A hop still copies a default-branch Follow-up's evidence, and its issue is closed from the start; a hop needs the declaration, so entries left without one have nothing to keep them.
  const isFollowUp = (identity: Identity): boolean => declarations.some(record => sameIdentity(record.identity, identity) && record.flow === 'follow-up')
  const ended = listIdentities([...entries, ...declarations]).filter(identity => identity.issues.length > 0
    && (!branches.has(identity.branch) || (isUnitOnBase(identity, git) && !isFollowUp(identity))))
  const issues = [...new Set(ended.flatMap(identity => identity.issues))]
  const reads = await Promise.all(issues.map(async issue => ({ issue, read: await readIssue(port.processes, issue) })))
  if (reads.some(({ read }) => !read.isOk)) return null
  const closed = new Set(reads.flatMap(({ issue, read }) => read.isOk && read.value.state === 'CLOSED' ? [issue] : []))
  const retired = ended.filter(identity => identity.issues.every(issue => closed.has(issue)))
  const isRetired = (identity: Identity): boolean => retired.some(other => sameIdentity(other, identity))
  return { isEntryRemoved: entry => isRetired(entry.identity), isDeclarationRemoved: isRetired }
}

/**
 * Lists each distinct identity the records name.
 * @param records - Entries or declarations.
 * @returns Every identity once, in first-seen order.
 */
function listIdentities(records: Pick<UnitEntry, 'identity'>[]): Identity[] {
  return records.map(record => record.identity).filter((identity, index, all) => all.findIndex(other => sameIdentity(other, identity)) === index)
}

/**
 * Removes expired temporary files, mailbox staging included, orphaned run artifacts, transition logs and observed slice ends while preserving live
 * owners and displayed runs; a unit's log and observed ends live as long as its declaration.
 * @param port - The engine calls.
 * @returns Once swept; outside a repository or with an unreadable common directory, nothing is removed.
 */
async function pruneFiles(port: EnginePort): Promise<void> {
  const commonDir = await readCommonDir(port)
  // read site: pruning.pruneFiles.common
  if (commonDir.kind !== 'found') return
  const common = commonDir.value
  const sid = await port.readSessionId()
  // why: an owner whose mirror exists is live, whatever units its mirror names.
  const sessions = await port.files.list(recordsPath(common, 's'))
  const live = new Set([`${sid}.json`, ...sessions.map(entry => entry.name)])
  // read site: pruning.pruneFiles
  // why: a run a mirror that cannot be read names would read as orphaned, so no file is pruned.
  const read = await readMirrors(port)
  if (read.kind !== 'found') return
  const mirrors = read.value
  const named = new Set(mirrors.flatMap(mirror => mirror.session.units.flatMap(unit => [...unit.verifyRuns, ...unit.runs].map(run => run.runId))))
  const memory = sessionMemory.runViews.get(sid)
  const held = new Set([memory?.live?.runId, memory?.published.runId, memory?.last?.runId])
  // why: A session writes its mirror only on its first record change, so owner liveness cannot keep a temporary file.
  const expiry = await port.now() - temporaryExpiryMs
  for (const bucket of recordBuckets) {
    // why: the bucket directory may not exist yet.
    const entries = await port.files.list(recordsPath(common, bucket)).catch(() => [])
    // why: a content capture's copy and stamp carry the index's own mtime, so only its fresh .live marker shows the capture is running.
    const capturing = new Set(entries.flatMap(({ name, mtimeMs }) => name.endsWith('.live') && mtimeMs >= expiry ? [name.slice(0, -'.live'.length)] : []))
    for (const { name, mtimeMs } of entries) {
      const temporary = name.match(/^(\.tmp-([^/\\]+)-\d+)(?:\.lock|\.stamp|\.live)?$/)
      const sidecar = bucket === 'runs' ? name.match(/^(\d+-\d+-([^/\\]+))\.json$/) : null
      const log = bucket === 'runs' ? name.match(/^([^/\\]+)-(\d+-\d+-\1)\.log(?:\.output|\.tmp|\.fifo-(?:in|tail|count))?$/) : null
      const owner = temporary?.[2] ?? sidecar?.[2] ?? log?.[1]
      const runId = sidecar?.[1] ?? log?.[2]
      if (!owner) continue
      const dead = !live.has(`${owner}.json`)
      if (temporary ? mtimeMs < expiry && !capturing.has(temporary[1]!) : runId && !named.has(runId) && (dead || owner === sid && !held.has(runId))) {
        logFailure(port, 'orphan file delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, bucket, name))))
      }
    }
  }
  // why: a failed listing must not read as no declarations, which would delete every log.
  const declared = new Set((await port.files.list(recordsPath(common, 'u'))).map(entry => entry.name))
  await sweepBucket(port, common, 'log', async name => {
    const hash = name.match(/^([0-9a-f]+)\.jsonl$/)?.[1]
    if (hash && !declared.has(`${hash}.json`)) logFailure(port, 'orphan log delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, 'log', name))))
  })
  await sweepBucket(port, common, 'end', async name => {
    if (/^[0-9a-f]+$/.test(name) && !declared.has(`${name}.json`)) {
      await bestEffort(port, 'orphan observed end delete', () => deleteObservedEnds(port, recordsPath(common, 'end', name)), undefined)
    }
  })
  await sweepMailStaging(port, common, expiry)
  await pruneSessionHosts(port, common)
  await pruneRung(port, common)
  await pruneScopedStalls(port, common)
}

/**
 * Removes the stall watchdog's records that belong to one coordinator once that coordinator's scope record is gone: its pause record, and
 * each unit's idle period and owed inform it keeps; a record whose coordinator cannot be read, or whose scope record's absence cannot be
 * proven, is kept.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once swept.
 */
async function pruneScopedStalls(port: EnginePort, common: string): Promise<void> {
  // why: the bucket exists only once a stall was reported or a watchdog paused.
  const listed = await settle(port.files.list(recordsPath(common, 'stalls')))
  if (!listed.isOk) return
  for (const { name } of listed.value) {
    const paused = /^paused-(.+)\.json$/.exec(name)?.[1]
    // read site: pruning.pruneScopedStalls
    // why: a record whose coordinator cannot be read names no scope to judge, so it is kept.
    const kept = /^\d+\.(?:idle|inform)\.json$/.test(name) ? matchRead(await readJsonFile(port.files, recordsPath(common, 'stalls', name)),
      { found: value => value, absent: () => undefined, unreadable: () => undefined }) : undefined
    const coordinator = paused ?? (isRecord(kept) && typeof kept.coordinator === 'string' && kept.coordinator ? kept.coordinator : undefined)
    if (coordinator && await isAbsent(port.files, recordsPath(common, 'delegation', `${coordinator}.json`))) {
      logFailure(port, 'stall record delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, 'stalls', name))))
    }
  }
}

/**
 * Removes the coordinator monitor's markers it no longer needs: a mail marker once that mail is in no new/ and the marker is older than a
 * tick, and a heartbeat once its session's scope record is gone.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once swept.
 */
async function pruneRung(port: EnginePort, common: string): Promise<void> {
  // why: the bucket exists only once a coordinator's monitor rang or beat.
  const markers = await settle(port.files.list(recordsPath(common, 'rung')))
  if (!markers.isOk || !markers.value.length) return
  // why: a mailbox that cannot be listed keeps its markers, since its mail may still be unread.
  const boxes = await settle(port.files.list(recordsPath(common, 'mail')))
  if (!boxes.isOk) return
  const unread = (await Promise.all(boxes.value.map(({ name }) => port.files.list(`${recordsPath(common, 'mail')}/${name}/new`).then(entries => entries.map(entry => entry.name),
    async () => await isAbsent(port.files, `${recordsPath(common, 'mail')}/${name}/new`) ? [] : null))))
  if (unread.includes(null)) return
  const waiting = new Set(unread.flat())
  const now = await port.now()
  for (const { name, mtimeMs } of markers.value) {
    const session = /^heartbeat-(.+)$/.exec(name)?.[1]
    const isDone = session ? await isAbsent(port.files, recordsPath(common, 'delegation', `${session}.json`))
      : /^.+\.\d+$/.test(name) && !waiting.has(`${name}.json`) && now - mtimeMs > tickMs
    if (isDone) logFailure(port, 'rung marker delete', hasExitedZero(await removeFile(port.processes, recordsPath(common, 'rung', name))))
  }
}
