import type { ProgressReadError } from '../../types'
import { moduleState } from '../lib/module-state'
import type { ProcessOutput } from '../lib/process'
import type { Read } from '../lib/read'
import { settle } from '../lib/result'
import type { EnginePort } from './engine-port'

/** What one Progress observation's boundary saw: the port it reads through, and what it read. */
export interface ObservationTrace {
  /** The port beneath the observation's sharing port: it answers immutable git reads from the cache and records what reaches the boundary. */
  port: EnginePort
  /** The directories whose listings fingerprint the records the observation read, listed or probed. */
  directories: Set<string>
  /** The cache keys the observation used, which a complete observation keeps. */
  used: Set<string>
  /**
   * The source of the newest boundary failure that no later success of its source cleared, else of the newest boundary call, since a
   * content failure (a foreign sub-issue, an answer that does not parse) follows a read that succeeded; null when nothing was read.
   */
  failure: () => ProgressReadError['source'] | null
}

/** A records fingerprint: the listings' text, and the newest modification time they hold. */
export interface RecordsFingerprint { key: string; newestMs: number }

/**
 * Kept across observations: git's answers about commits, by the command with every branch operand replaced by its commit, and decoded
 * records, by decoder, path and text.
 */
const cache = moduleState(() => ({ answers: new Map<string, ProcessOutput>(), decoded: new Map<string, Read<unknown>>() }))
/** The branch-tip listing's options, as the sharing port reads it. */
const branchTips = '--format=%(refname) %(objectname)'
/** The format a first-parent chain is read with. */
const chainFormat = '--format=%H%x09%P%x09%s'
/** A full commit id, SHA-1 or SHA-256. */
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * Builds the port one observation reads through, beneath its sharing port. Ancestry, merge-base and first-parent log reads are run on
 * the commits this observation's branch-tip listing names and answered from the cache when an earlier observation ran the same; only an
 * exit 0, or an exit 1 of `--is-ancestor`, is kept. Every records path read, listed or probed is recorded, outside `progress/` and `locks/`.
 * @param port - The engine calls.
 * @param records - The records directory.
 * @returns The trace.
 */
export function traceObservation(port: EnginePort, records: string): ObservationTrace {
  const directories = new Set<string>()
  const used = new Set<string>()
  const tips = new Map<string, string>()
  const failed: ProgressReadError['source'][] = []
  const newest: { source: ProgressReadError['source'] | null } = { source: null }
  // why: one boundary-wide record of failures names the source without tagging each read site; a benign failure just before a decode failure can mislabel it.
  const mark = (source: ProgressReadError['source'], isFailed: boolean): void => {
    newest.source = source
    const at = failed.indexOf(source)
    if (at >= 0) failed.splice(at, 1)
    if (isFailed) failed.push(source)
  }
  const isTracked = (path: string): boolean => path.startsWith(`${records}/`) && !path.startsWith(`${records}/progress/`) && !path.startsWith(`${records}/locks/`)
    && path !== `${records}/progress` && path !== `${records}/locks`
  const note = <T>(path: string, directory: string, read: () => Promise<T>): Promise<T> => {
    if (!isTracked(path)) return read()
    directories.add(directory)
    return read().then(value => { mark('records', false); return value }, (error: unknown) => { mark('records', true); throw error })
  }
  const parent = (path: string): string => path.slice(0, path.lastIndexOf('/'))
  const run: EnginePort['processes']['run'] = async (argv, options) => {
    const source = argv[0] === 'gh' ? 'gh' : argv[0] === 'git' ? 'git' : null
    const key = cacheKey(argv, tips)
    if (key !== null) {
      used.add(key)
      const held = cache.answers.get(key)
      if (held) return held
    }
    const output = await port.processes.run(key === null ? argv : JSON.parse(key) as string[], options)
      .catch((error: unknown) => { if (source) mark(source, true); throw error })
    if (source === 'gh') mark('gh', output.exitCode !== 0)
    // why: git exits 1 for a plain "no" (an ancestry probe, a missing ref), and 128 or more when it fails.
    if (source === 'git' && (output.exitCode === 0 || output.exitCode >= 128)) mark('git', output.exitCode !== 0)
    if (source) newest.source = source
    if (key !== null && (output.exitCode === 0 || output.exitCode === 1 && argv.includes('--is-ancestor'))) cache.answers.set(key, output)
    if (output.exitCode === 0 && isBranchTips(argv)) readTips(output.stdout, tips)
    return output
  }
  return {
    directories, used, failure: () => failed.at(-1) ?? newest.source,
    port: { ...port,
      files: { ...port.files,
        read: path => note(path, parent(path), () => port.files.read(path)),
        exists: path => note(path, parent(path), () => port.files.exists(path)),
        stat: path => note(path, parent(path), () => port.files.stat(path)),
        list: path => note(path, path, () => port.files.list(path)) },
      processes: { ...port.processes, run } },
  }
}

/**
 * Adds the decode cache to an observation's sharing port: a record whose decoder, path and text an earlier observation decoded is not
 * decoded again. Its text is still read, through the sharing port, so the decode's own read reuses it.
 * @param port - The observation's sharing port.
 * @param trace - The observation's trace, which records the keys used.
 * @returns The port.
 */
export function withDecodeCache(port: EnginePort, trace: ObservationTrace): EnginePort {
  const shared = port.readDecoded
  if (!shared) return port
  const readDecoded = async <T>(path: string, what: string, decode: () => Promise<Read<T>>): Promise<Read<T>> => {
    // why: an unread text has no key, so the decode reads and names the failure itself.
    const text = await settle(port.files.read(path))
    if (!text.isOk) return shared(path, what, decode)
    const key = JSON.stringify(['decode', what, path, text.value])
    trace.used.add(key)
    const held = cache.decoded.get(key)
    if (held) return held as Read<T>
    const read = await shared(path, what, decode)
    if (read.kind === 'found') cache.decoded.set(key, read)
    return read
  }
  return { ...port, readDecoded }
}

/**
 * Drops every cached answer and decoded record a complete observation did not use.
 * @param used - The keys it used.
 */
export function keepOnly(used: ReadonlySet<string>): void {
  for (const map of [cache.answers, cache.decoded]) for (const key of map.keys()) if (!used.has(key)) map.delete(key)
}

/**
 * Fingerprints records by the listings of their directories: each entry's name and modification time, a failed listing as such.
 * @param port - The engine calls.
 * @param directories - The directories.
 * @returns The fingerprint.
 */
export async function fingerprintRecords(port: EnginePort, directories: Iterable<string>): Promise<RecordsFingerprint> {
  const listed = await Promise.all([...directories].sort().map(async directory => {
    const entries = await settle(port.files.list(directory))
    return { directory, entries: entries.isOk ? entries.value.map(entry => `${entry.name}:${entry.mtimeMs}`).sort() : null }
  }))
  const newestMs = Math.max(-Infinity, ...listed.flatMap(each => each.entries ?? []).map(entry => Number(entry.slice(entry.lastIndexOf(':') + 1))))
  return { key: JSON.stringify(listed), newestMs }
}

/**
 * Keys an immutable git read on commits: `merge-base [--is-ancestor] A B` and `log --first-parent <chain format> <revs> --`, each branch
 * operand replaced by its commit in the listing.
 * @param argv - The command line.
 * @param tips - The observation's branch tips, by name.
 * @returns The command on commits, as JSON, or null when the read is not cached.
 */
function cacheKey(argv: string[], tips: ReadonlyMap<string, string>): string | null {
  const [program, ...rest] = argv
  const args = rest.filter(arg => arg !== '--no-optional-locks')
  if (program !== 'git') return null
  const [command, ...operands] = args
  const revs = command === 'merge-base' ? operands.filter(arg => arg !== '--is-ancestor')
    : command === 'log' && operands[0] === '--first-parent' && operands[1] === chainFormat && operands.at(-1) === '--' ? operands.slice(2, -1).filter(arg => arg !== '--not')
      : null
  if (revs === null || command === 'merge-base' && revs.length !== 2) return null
  const commits = new Map(revs.map(rev => [rev, rev.startsWith('refs/heads/') ? tips.get(rev.slice('refs/heads/'.length)) ?? null : commitId.test(rev) ? rev : null]))
  if ([...commits.values()].some(commit => commit === null)) return null
  return JSON.stringify(['git', '--no-optional-locks', ...args.map(arg => commits.get(arg) ?? arg)])
}

/**
 * Tells the branch-tip listing.
 * @param argv - The command line.
 * @returns Whether it is.
 */
function isBranchTips(argv: string[]): boolean {
  const args = argv.slice(1).filter(arg => arg !== '--no-optional-locks')
  return argv[0] === 'git' && args.length === 2 && args[0] === 'for-each-ref' && args[1] === branchTips
}

/**
 * Records the local branches' tips from a branch-tip listing.
 * @param text - The listing.
 * @param tips - Where they are recorded, by name.
 */
function readTips(text: string, tips: Map<string, string>): void {
  for (const line of text.split('\n')) {
    if (!line.startsWith('refs/heads/')) continue
    tips.set(line.slice('refs/heads/'.length, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1))
  }
}
