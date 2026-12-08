import { parseScope } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import type { Read, ReadFailure } from '../lib/read'
import { readRecordFile } from '../lib/json'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { listRecordNames } from './record-store'
import { readCommonDir, readRecordsCommonDir, recordsPath } from './record-paths'

/** The scopes that read, in file-name order, and one failure per scope file that did not. */
interface ScopeListing { kind: 'listed'; scopes: DelegationScope[]; failures: ReadFailure[] }

/** The scopes listed, or the read that left the listing unknown. */
export type ScopesRead = ScopeListing | { kind: 'unreadable'; failure: ReadFailure }

// why: the scopes live beside the session mirrors, under the common directory every worktree shares, so a unit session in any worktree reads them; each file has one writer, its coordinator, so no cross-process write can lose an issue.
const bucket = 'delegation'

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
  return recordsPath(read.value, bucket, `${sessionId}.json`)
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
  return readRecordFile(port.files, recordsPath(read.value, bucket, `${sessionId}.json`), 'delegation scope', (value): Result<DelegationScope> => {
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
 * @throws When the file cannot be read, is not JSON, is no valid scope or names another session, naming the file: an unread scope is
 * never taken for none, which the next `/flow delegate` would overwrite.
 */
export async function readOwnScope(port: EnginePort): Promise<DelegationScope | null> {
  // read site: delegation.readOwnScope
  return matchRead(await readOwnScopeRecord(port), { found: scope => scope, absent: () => null, unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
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
 * Lists every coordinator's scope in the repository, in file-name order, keeping each scope file that cannot be read as its failure.
 * @param port - The engine calls.
 * @returns The scopes that read and one failure per file that does not read, does not parse or names another session; unreadable when
 * the git common directory or the listing cannot be read.
 */
export async function readScopes(port: EnginePort): Promise<ScopesRead> {
  const commonRead = await readRecordsCommonDir(port)
  if (commonRead.kind === 'unreadable') return { kind: 'unreadable', failure: commonRead.failure }
  const common = commonRead.value
  const directory = recordsPath(common, bucket)
  const names = await settle(listRecordNames(port, directory))
  if (!names.isOk) return { kind: 'unreadable', failure: { what: `the delegation scope directory ${directory}`, error: `the listing failed: ${names.error.split('\n')[0] ?? ''}`, check: directory } }
  const scopes: DelegationScope[] = []
  const failures: ReadFailure[] = []
  for (const name of names.value.filter(each => each.endsWith('.json')).sort((x, y) => x.localeCompare(y))) {
    const read = await readRecordFile(port.files, recordsPath(common, bucket, name), 'delegation scope', (value): Result<DelegationScope> => {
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
