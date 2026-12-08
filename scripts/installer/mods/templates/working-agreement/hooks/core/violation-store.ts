import { hashObject } from '../lib/git'
import type { Violation, ViolationFact } from '../../types'
import { readJson } from '../lib/json'
import { isRecord } from '../lib/guards'
import type { EnginePort } from './engine-port'
import { logEvent } from './flow-log'
import { atomicReplace } from './record-store'
import { readSession, updateSession } from './session-records'
import { readCommonDir, recordsPath } from './record-paths'
import { withRecordLock } from './session-memory'
import { describeReadFailure } from '../domain/read-direction'

/** Attribution shared by the facts one turn's end observed: the turn's attribution id and its time interval. */
export interface WindowAttribution { toolUseId: string; start: number; end: number }

/**
 * Reads every valid shared dismissal, retaining them independently of session lifetimes.
 * @param port - The engine calls.
 * @returns The dismissed fact identities; none outside a repository or when the common directory is unreadable.
 */
export async function readDismissals(port: EnginePort): Promise<Set<string>> {
  const read = await readCommonDir(port)
  // why: dismissals that cannot be read show every violation open, the safe direction: it never hides a violation.
  // read site: violation-store.readDismissals
  if (read.kind !== 'found') return new Set()
  const common = read.value
  const directory = recordsPath(common, 'd')
  // why: the bucket directory may not exist yet.
  const entries = await port.files.list(directory).catch(() => [])
  const facts = await Promise.all(entries.filter(entry => entry.name.endsWith('.json')).map(async entry => {
    // why: A dismissal that cannot be read shows its violation open, the safe direction: it never hides a violation.
    const value: unknown = await readJson(port.files, recordsPath(common, 'd', entry.name)).catch(() => undefined)
    return isRecord(value) && value.v === 1 && typeof value.factId === 'string' && entry.name === `${value.factId}.json` ? value.factId : null
  }))
  return new Set(facts.filter((fact): fact is string => fact !== null))
}

/**
 * Atomically dismisses exactly the facts displayed when the user pressed the button.
 * @param port - The engine calls.
 * @param factIds - Every displayed fact identity.
 * @returns Once every fact is dismissed.
 * @throws When the common directory is absent or unreadable, or a dismissal cannot be written.
 */
export async function dismissViolations(port: EnginePort, factIds: string[]): Promise<void> {
  const read = await readCommonDir(port)
  // read site: violation-store.dismissViolations
  if (read.kind === 'absent') throw new Error('repository unreadable')
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const common = read.value
  const session = await readSession(port)
  for (const factId of factIds) {
    await atomicReplace(port, recordsPath(common, 'd', `${factId}.json`), JSON.stringify({ v: 1, factId }))
    logEvent(port, session, 'violation', { action: 'dismissed', factId })
  }
}

/**
 * Merges fact attribution under the session lock, retaining, for each set of unchecked reasons, only its latest turn and accumulated count.
 * @param port - The engine calls.
 * @param facts - The independently judged facts.
 * @param window - The turn and its time interval.
 * @returns This window's records, including already observed facts.
 */
export async function recordViolations(port: EnginePort, facts: ViolationFact[], window: WindowAttribution): Promise<Violation[]> {
  const sessionId = await port.readSessionId()
  const added = await Promise.all(facts.map(async fact => {
    const run = await hashObject(port.processes, JSON.stringify({ kind: fact.kind, fact: fact.fact }))
    if (run.exitCode !== 0 || !run.stdout.trim()) throw new Error('cannot hash guarantee fact')
    return { ...fact, factId: run.stdout.trim(), toolUseIds: [window.toolUseId], start: window.start, end: window.end, sessionId }
  }))
  const written = await withRecordLock(() => updateSession(port, async session => {
    const unchecked = added.find(record => record.kind === 'unchecked')
    const sameReasons = (record: Violation): boolean => record.kind === 'unchecked' && unchecked?.kind === 'unchecked' && record.fact.reasons.join() === unchecked.fact.reasons.join()
    const previous = unchecked ? session.violations?.findLast(sameReasons) : undefined
    const continuing = previous?.kind === 'unchecked' && !(await readDismissals(port)).has(previous.factId) ? previous : undefined
    const observed = added.map((record): Violation => record.kind === 'unchecked' ? {
      ...record, count: continuing ? continuing.count + 1 : 1, start: continuing?.start ?? record.start,
    } : record)
    const violations = (session.violations ?? []).filter(record => !sameReasons(record))
    for (const record of observed) {
      const index = violations.findIndex(held => held.factId === record.factId)
      const held = violations[index]
      if (!held) violations.push(record)
      else violations[index] = { ...held, toolUseIds: [...new Set([...held.toolUseIds, ...record.toolUseIds])], start: Math.min(held.start, record.start), end: Math.max(held.end, record.end) }
    }
    return { ...session, violations }
  }))
  if (written) for (const record of added) logEvent(port, written.session, 'violation', { action: 'recorded', factId: record.factId, kind: record.kind })
  return added.flatMap(record => written?.session.violations?.find(held => held.factId === record.factId) ?? [])
}
