import { matchRead } from '../lib/read'
import type { Judgement } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { readOwnScopeRecord } from './delegation'
import type { EnginePort } from './engine-port'
import { moduleState } from '../lib/module-state'

/** The failure this load last notified the coordinator of, cleared once the scope reads again. */
interface Notified { text: string | null }

const notified = moduleState((): Notified => ({ text: null }))
const roleNotified = moduleState((): Notified => ({ text: null }))

/**
 * Checks a coordinator's own scope before its sweeps, which all read it and fail silently on it: an unreadable scope notifies the
 * coordinator once per distinct failure, and a scope that reads again lets the next failure notify; each prompt and `/flow report` show it.
 * @param port - The engine calls.
 * @returns Once the notification matches what the scope read established.
 */
export async function watchOwnScope(port: EnginePort): Promise<void> {
  // read site: scope-watch.watchOwnScope
  const text = matchRead(await readOwnScopeRecord(port), {
    found: () => null,
    absent: () => null,
    unreadable: failure => `this coordinator cannot read its scope: ${describeReadFailure(failure)}; its units are not checked for stalls, escalated or closed until it reads`,
  })
  if (notified.text === text) return
  notified.text = text
  if (text) await port.notify(text)
}

/**
 * Tells the session once per distinct failure that its role cannot be read, as the coordinator's checks then skip it unseen; a role
 * that reads again lets the next failure notify.
 * @param port - The engine calls.
 * @param role - The tick's role judgement.
 * @returns Once the notification matches the judgement.
 */
export async function watchOwnRole(port: EnginePort, role: Judgement): Promise<void> {
  const text = role.kind === 'unreadable'
    ? `whether this session is a coordinator is unknown: ${describeReadFailure(role.failure)}; its units are not checked for stalls, escalated or closed until it reads`
    : null
  if (roleNotified.text === text) return
  roleNotified.text = text
  if (text) await port.notify(text)
}
