import { settle } from '../lib/result'
import type { EnginePort } from './engine-port'

/** A path as a strict read finds it: present, or unknown when neither its presence nor its absence is proven. */
export interface Probed { path: string; state: 'present' | 'unknown' }

/** Tells whether an ancestor's listing confirms a path absent. */
type AbsenceProof = (port: EnginePort, path: string) => Promise<boolean>

/**
 * Reads each path strictly, dropping those proven absent: a listing of its directory settles it, and only a directory that cannot be
 * listed leaves the path to its own read.
 * @param port - The engine calls.
 * @param paths - The candidates.
 * @param isConfirmedAbsent - Proves a path absent, by the caller's own record store.
 * @returns The paths present or unknown, in order.
 */
export async function probeAll(port: EnginePort, paths: string[], isConfirmedAbsent: AbsenceProof): Promise<Probed[]> {
  const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/'))
  const parents = [...new Set(paths.map(parentOf))]
  const listings = new Map(await Promise.all(parents.map(async parent => [parent, await settle(port.files.list(parent))] as const)))
  const probed = await Promise.all(paths.map(async (path): Promise<Probed | null> => {
    const listed = listings.get(parentOf(path))
    if (!listed?.isOk) return probe(port, path, isConfirmedAbsent)
    return listed.value.some(entry => entry.name === path.slice(path.lastIndexOf('/') + 1)) ? { path, state: 'present' } : null
  }))
  return probed.filter((entry): entry is Probed => entry !== null)
}

/**
 * Reads whether a path exists: a stat that succeeds proves it present, only an ancestor's listing proves it absent.
 * @param port - The engine calls.
 * @param path - The path.
 * @param isConfirmedAbsent - Proves a path absent, by the caller's own record store.
 * @returns Present or unknown, or null when it is proven absent.
 */
export async function probe(port: EnginePort, path: string, isConfirmedAbsent: AbsenceProof): Promise<Probed | null> {
  if ((await settle(port.files.stat(path))).isOk) return { path, state: 'present' }
  return await isConfirmedAbsent(port, path) ? null : { path, state: 'unknown' }
}
