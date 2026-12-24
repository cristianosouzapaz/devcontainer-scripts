import { parseScope } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, Read, ReadFailure } from '../lib/read'
import { readRecordFile } from '../lib/json'
import { hasOnlyKeys, isRecord } from '../lib/guards'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { atomicReplace, listRecordNames } from './delegation-store'
import { readCommonDir, readRecordsCommonDir, layerPath } from './delegation-records'
import { UnwrittenError } from './record-paths-pure'

/** The scopes that read, in file-name order, and one failure per scope file that did not. */
interface ScopeListing { kind: 'listed'; scopes: DelegationScope[]; failures: ReadFailure[] }

/** The scopes listed, or the read that left the listing unknown. */
export type ScopesRead = ScopeListing | { kind: 'unreadable'; failure: ReadFailure }

// why: the scopes live beside the session mirrors, under the common directory every worktree shares, so a unit session in any worktree reads them; each file has one writer, its coordinator, so no cross-process write can lose an issue.
const bucket = 'delegation'
// why: a coordinator's role record sits beside its scope file under a suffix no scope file name takes, so the scope listing passes it over.
const coordinatorSuffix = '.coordinator.json'

/**
 * Names a coordinator's scope file.
 * @param port - The engine calls.
 * @param sessionId - The coordinator session.
 * @returns The file path.
 * @throws Outside a repository, or naming the read when the git common directory cannot be read.
 */
export async function scopePath(port: EnginePort, sessionId: string): Promise<string> {
  const read = await readCommonDir(port)
  // read site: delegation.scopePath
  if (read.kind === 'absent') throw new Error('not in a repository')
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  return layerPath(read.value, bucket, `${sessionId}.json`)
}

/**
 * Reads this session's own scope file: one that is no valid scope, or names another session, is unreadable, never none.
 * @param port - The engine calls.
 * @returns The scope, absent when its file is proven missing, or unreadable naming the file, or the git common directory, unreadable outside a repository too.
 */
export async function readOwnScopeRecord(port: EnginePort): Promise<Read<DelegationScope>> {
  const sessionId = await port.readSessionId()
  const read = await readRecordsCommonDir(port)
  if (read.kind === 'unreadable') return read
  return readRecordFile(port.files, layerPath(read.value, bucket, `${sessionId}.json`), 'delegation scope', (value): Result<DelegationScope> => {
    const scope = parseScope(value)
    if (!scope) return fail('its keys or values are not those of a scope')
    // why: a scope at this session's path that names another session is no scope of this session's, and is never rewritten as one.
    return scope.sessionId === sessionId ? succeed(scope) : fail(`it names session ${scope.sessionId}`)
  })
}

/**
 * Reads this session's own scope.
 * @param port - The engine calls.
 * @returns The scope, or null when its file is proven missing, so this session delegates nothing.
 * @throws An unwritten error when the session id or the file cannot be read, the file is not JSON, is no valid scope or names another session, naming the file: an
 * unread scope is never taken for none, which the next `/flow delegate` would overwrite, and a write that needed it never ran.
 */
export async function readOwnScope(port: EnginePort): Promise<DelegationScope | null> {
  // read site: delegation.readOwnScope
  // why: a session id that cannot be read leaves the scope unread as well.
  const read = await readOwnScopeRecord(port).catch((error: unknown) => { throw new UnwrittenError(formatErrorLine(error)) })
  return matchRead(read, { found: scope => scope, absent: () => null, unreadable: failure => { throw new UnwrittenError(describeReadFailure(failure)) } })
}

/**
 * Reads this session's own scope for an action it grants, which refuses before it changes anything when the scope cannot be read.
 * @param port - The engine calls.
 * @returns The scope, null when its file is proven missing, or the refusal naming the read.
 */
export async function readOwnScopeOrRefusal(port: EnginePort): Promise<Result<DelegationScope | null>> {
  // read site: delegation.readOwnScopeOrRefusal
  return matchRead<DelegationScope, Result<DelegationScope | null>>(await readOwnScopeRecord(port), { found: succeed, absent: () => succeed(null),
    unreadable: failure => fail(`${describeReadFailure(failure)}; nothing was changed`) })
}

/**
 * Names a coordinator's role record, beside its scope file.
 * @param port - The engine calls.
 * @param sessionId - The coordinator session.
 * @returns The file path.
 * @throws Outside a repository, or naming the read when the git common directory cannot be read.
 */
async function coordinatorPath(port: EnginePort, sessionId: string): Promise<string> {
  const read = await readCommonDir(port)
  // read site: delegation.coordinatorPath
  if (read.kind === 'absent') throw new Error('not in a repository')
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  return layerPath(read.value, bucket, `${sessionId}${coordinatorSuffix}`)
}

/**
 * Judges whether this session is a coordinator: its role record holds its own session id, or, after a session change, the role record
 * of the session its engine state came from, which is then carried to its own id, unless the chat was cleared meanwhile.
 * @param port - The engine calls.
 * @param known - The session id the caller read before the state's owner its port holds, read here when not given.
 * @returns Yes when the record is there, no when it is proven missing, or unreadable naming the session id, the record or the git common directory,
 * outside a repository too: an unread role is never taken for none.
 */
export async function judgeOwnCoordinator(port: EnginePort, known?: Result<string>): Promise<Judgement> {
  const id = known ?? await settle(port.readSessionId())
  // why: worded as the unit gate words the same read, so a refusal names it alike whichever check meets it first.
  if (!id.isOk) return { kind: 'unreadable', failure: { what: 'the session id', error: `the session id read failed (${id.error.split('\n')[0] ?? ''})`, check: '', isVerbatim: true } }
  const sessionId = id.value
  const common = await readRecordsCommonDir(port)
  if (common.kind === 'unreadable') return common
  const readRole = (holder: string): Promise<Read<true>> => readRecordFile(port.files, layerPath(common.value, bucket, `${holder}${coordinatorSuffix}`), 'coordinator role',
    (value): Result<true> => isRecord(value) && hasOnlyKeys(value, ['v', 'sessionId']) && value.v === 1 && value.sessionId === holder ? succeed(true) : fail('it is no role record of this session'))
  const read = await readRole(sessionId)
  if (read.kind === 'unreadable') return read
  if (read.kind === 'found') return { kind: 'yes' }
  // why: the engine carries a session's state to the new id a session change gives it, which still names the old id; the role goes with it.
  const owner = await settle(port.readFlow({ form: 'session', fields: ['stateOwner'] }))
  const state = owner.isOk ? owner.value.stateOwner ?? { kind: 'unreadable' as const, why: 'the core gave no answer' } : { kind: 'unreadable' as const, why: owner.error }
  if (state.kind === 'unreadable') return { kind: 'unreadable', failure: { what: "this session's engine state", error: state.why.split('\n')[0] ?? '', check: 'the session state, by asking the user to restart the session' } }
  if (state.kind === 'absent' || state.value === sessionId) return { kind: 'no' }
  const held = state.value
  const carried = await readRole(held)
  if (carried.kind !== 'found') return carried.kind === 'absent' ? { kind: 'no' } : carried
  // why: a carry that fails to land leaves the session a coordinator for this call, and the next judgement carries it again.
  // why: a /clear since the id was read leaves this record's chat behind, and the cleared chat never takes the role, so the id is read again, never from a sharing port's kept one.
  const now = await settle((port.unshared ?? port).readSessionId())
  if (now.isOk && now.value === sessionId) await settle(atomicReplace(port, layerPath(common.value, bucket, `${sessionId}${coordinatorSuffix}`), JSON.stringify({ v: 1, sessionId })))
  return { kind: 'yes' }
}

/**
 * Tells whether this session is a coordinator, for an action only a coordinator may take or a fact only it is shown.
 * @param port - The engine calls.
 * @returns Whether its role record is there.
 * @throws When the role cannot be read, naming the read.
 */
export async function isOwnCoordinator(port: EnginePort): Promise<boolean> {
  const judged = await judgeOwnCoordinator(port)
  // read site: delegation.isOwnCoordinator
  if (judged.kind === 'unreadable') throw new Error(describeReadFailure(judged.failure))
  return judged.kind === 'yes'
}

/**
 * Makes this session a coordinator, by writing its role record.
 * @param port - The engine calls.
 * @returns Once the record is written.
 */
export async function writeCoordinatorRecord(port: EnginePort): Promise<void> {
  const sessionId = await port.readSessionId()
  await atomicReplace(port, await coordinatorPath(port, sessionId), JSON.stringify({ v: 1, sessionId }))
}

/**
 * Lists every coordinator's scope in the repository, in file-name order, keeping each scope file that cannot be read as its failure.
 * @param port - The engine calls.
 * @returns The scopes that read and one failure per file that does not read, does not parse or names another session; unreadable when
 * the git common directory or the listing cannot be read.
 */
export async function readScopes(port: EnginePort): Promise<ScopesRead> {
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return { kind: 'unreadable', failure: commonRead.failure }
  const common = commonRead.value
  const directory = layerPath(common, bucket)
  const names = await settle(listRecordNames(port, directory))
  if (!names.isOk) return { kind: 'unreadable', failure: { what: `the delegation scope directory ${directory}`, error: `the listing failed: ${names.error.split('\n')[0] ?? ''}`, check: directory } }
  const scopes: DelegationScope[] = []
  const failures: ReadFailure[] = []
  for (const name of names.value.filter(each => each.endsWith('.json') && !each.endsWith(coordinatorSuffix)).sort((x, y) => x.localeCompare(y))) {
    const read = await readRecordFile(port.files, layerPath(common, bucket, name), 'delegation scope', (value): Result<DelegationScope> => {
      const scope = parseScope(value)
      if (!scope) return fail('its keys or values are not those of a scope')
      // why: a scope is named by its coordinator, so a file under another session's name is no scope that either session holds.
      return name === `${scope.sessionId}.json` ? succeed(scope) : fail(`it names session ${scope.sessionId}`)
    })
    if (read.kind === 'found') scopes.push(read.value)
    else if (read.kind === 'unreadable') failures.push(read.failure)
  }
  return { kind: 'listed', scopes, failures }
}
