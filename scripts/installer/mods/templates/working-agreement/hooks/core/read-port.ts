import type { EnginePort } from './engine-port'
import type { Read } from '../lib/read'

/** The records the sharing port reuses reads under: the `working-agreement` directory of the git common directory. */
interface SharingOptions { records: string }

/** A read's kept answer, absent until one is started and again after it rejected. */
interface Memo<T> { held?: Promise<T> }

/** How the sharing port treats a process call: reused per key, run every time, or run after dropping every reused read. */
type RunClass = 'shared' | 'unshared' | 'write'

/** The engine methods that only read or report, which the sharing port passes through by the same function. */
type PassThrough = 'cause' | 'isGithubCacheOnly' | 'budgetLeft' | 'processes' | 'files' | 'clock' | 'logDebug' | 'now' | 'unshared'
  | `read${string}`

/** The engine methods that may write, each of which drops every reused read. */
type Invalidating = Exclude<keyof EnginePort, PassThrough>

const sharedGit = ['rev-parse', 'rev-list', 'merge-base', 'cat-file', 'diff', 'status']

const branchTips = '--format=%(refname) %(objectname)'

const pathspecEnv = new Set(['GIT_LITERAL_PATHSPECS=0', 'GIT_GLOB_PATHSPECS=0', 'GIT_ICASE_PATHSPECS=0'])

// why: a Record names every write-capable method, so one added to EnginePort fails to compile until it is classed here.
const writeKinds: Record<Invalidating, 'async' | 'sync'> = {
  writeSessionState: 'async', updateProcessState: 'async', updateProgress: 'async', writeView: 'async', patchView: 'async',
  writeLiveRun: 'async', writePaneView: 'async', openPane: 'async', copy: 'async', runSlashCommand: 'async', submitPrompt: 'async',
  sendToSession: 'async', notify: 'async', suggestPrompt: 'async', fillPrompt: 'async', registerSurface: 'async', toast: 'sync',
  repeat: 'sync', defer: 'sync',
}

/**
 * Shares repeated read-only process responses during one observation, including settled reads; a failed gh read is shared only while it runs.
 * Index captures and record writes still run on every call, preserving their allocation sequence. With `options`, it is plan's sharing port
 * instead: see createSharingPort.
 * @param port - The engine calls for this observation.
 * @param isGithubCacheOnly - Whether the observation answers from cached GitHub facts alone.
 * @param options - The records directory, which makes the port plan's sharing port.
 * @returns A port whose cache ends with this observation.
 */
export function createReadPort(port: EnginePort, isGithubCacheOnly = false, options?: SharingOptions): EnginePort {
  if (options) return createSharingPort(port, options.records)
  const readsByCommand = new Map<string, ReturnType<EnginePort['processes']['run']>>()
  return { ...port, ...isGithubCacheOnly ? { isGithubCacheOnly: true as const } : {}, processes: { ...port.processes, run: (argv, options) => {
    const gitArgs = argv.filter(arg => arg !== '--no-optional-locks')
    const gitCommand = argv[0] === 'git' ? gitArgs[gitArgs[1] === '-C' ? 3 : 1] : undefined
    const isGitRead = gitCommand !== undefined && [...sharedGit, 'for-each-ref', 'symbolic-ref'].includes(gitCommand)
      || gitCommand === 'worktree' && argv.at(-2) === 'list' && argv.at(-1) === '--porcelain'
    if (argv[0] !== 'gh' && !isGitRead) return port.processes.run(argv, options)
    const key = JSON.stringify([argv, options])
    const held = readsByCommand.get(key)
    if (held) return held
    const read = port.processes.run(argv, options)
    readsByCommand.set(key, read)
    // why: a failed gh read is never shared once it settled, so a retry of it reads GitHub again.
    const forget = (): void => { if (readsByCommand.get(key) === read) readsByCommand.delete(key) }
    if (argv[0] === 'gh') void read.then(output => { if (output.exitCode !== 0) forget() }, forget)
    return read
  } } }
}

/**
 * Names the port a write-side path reads and writes through: the unshared port beneath a sharing port, else the port itself.
 * @param port - The engine calls.
 * @returns The port whose reads are never reused.
 */
export function originalPort(port: EnginePort): EnginePort {
  return port.unshared ?? port
}

/**
 * Builds plan's sharing port: each shareable read (a record file read or listing, the branch-tip listing, the shared git reads and the
 * inventoried gh reads) reuses its key's first successful read until the next invalidation; every other read reaches the boundary each
 * time; a write or an unclassified operation drops every reused read when it starts and again when it settles. The session id and the
 * working directory are read once each for the port's life, which no write drops. A decoded record (readDecoded) is shared like a read,
 * frozen, and only while found. The port carries the original as `unshared`, whose writes drop nothing here.
 * @param port - The engine calls.
 * @param records - The records directory.
 * @returns The sharing port, whose reuse ends with it.
 */
function createSharingPort(port: EnginePort, records: string): EnginePort {
  const reads = new Map<string, Promise<unknown>>()
  const drop = (): void => { reads.clear() }
  // why: a read started while a write is in flight could hold what the write replaces, so the drop runs again once it settled.
  const invalidate = async <T>(write: () => Promise<T>): Promise<T> => {
    drop()
    try { return await write() } finally { drop() }
  }
  const share = <T>(key: string, read: () => Promise<T>, isFailed: (value: T) => boolean = () => false): Promise<T> => {
    const held = reads.get(key)
    if (held) return held as Promise<T>
    const pending = read()
    reads.set(key, pending)
    // why: a failed read is never reused, so the next attempt reaches the boundary.
    const forget = (): void => { if (reads.get(key) === pending) reads.delete(key) }
    void pending.then(value => { if (isFailed(value)) forget() }, forget)
    return pending
  }
  const isRecord = (path: string): boolean => path === records || path.startsWith(`${records}/`)
  const write = (name: Invalidating, args: never[]): unknown => (port[name] as (...a: never[]) => unknown)(...args)
  const writes = Object.fromEntries(Object.entries(writeKinds).map(([name, kind]) => [name, kind === 'async'
    ? (...args: never[]) => invalidate(async () => write(name as Invalidating, args))
    : (...args: never[]) => { drop(); return write(name as Invalidating, args) }])) as Pick<EnginePort, Invalidating>
  // why: a shared decoded value reaches every caller, so it is frozen whole and only a found one is kept.
  const readDecoded = <T>(path: string, what: string, decode: () => Promise<Read<T>>): Promise<Read<T>> =>
    share(`decode ${what} ${path}`, async () => deepFreeze(await decode()), read => read.kind !== 'found')
  return {
    ...port, ...writes, unshared: port, readDecoded, readSessionId: once(port.readSessionId), readCwd: once(port.readCwd),
    files: { ...port.files,
      read: path => isRecord(path) ? share(`read ${path}`, () => port.files.read(path)) : port.files.read(path),
      list: path => isRecord(path) ? share(`list ${path}`, () => port.files.list(path)) : port.files.list(path),
      write: (path, text) => invalidate(() => port.files.write(path, text)) },
    processes: { ...port.processes,
      run: (argv, options) => {
        const kind = classifyRun(argv)
        if (kind === 'unshared') return port.processes.run(argv, options)
        if (kind === 'write') return invalidate(() => port.processes.run(argv, options))
        return share(`run ${JSON.stringify([argv, options])}`, () => port.processes.run(argv, options), output => output.exitCode !== 0)
      },
      spawn: request => {
        drop()
        const stream = port.processes.spawn(request)
        const next = stream.next.bind(stream)
        const close = stream.return.bind(stream)
        return Object.assign(stream, {
          next: async (...args: Parameters<typeof next>) => {
            const pulled = await next(...args).catch((error: unknown) => { drop(); throw error })
            if (pulled.done) drop()
            return pulled
          },
          return: async (...args: Parameters<typeof close>) => { try { return await close(...args) } finally { drop() } },
        })
      } },
  }
}

/**
 * Freezes a value and everything it holds, so a value shared between callers cannot be changed by one of them.
 * @param value - The value.
 * @returns The same value, frozen.
 */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const field of Object.values(value)) deepFreeze(field)
  }
  return value
}

/**
 * Keeps a read's first successful answer for the port's life; no write drops it, and a rejected read is read again next time.
 * @param read - The read.
 * @returns The read, reaching the boundary until one succeeds.
 */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  const memo: Memo<T> = {}
  return () => {
    if (memo.held) return memo.held
    const pending = read()
    memo.held = pending
    void pending.catch(() => { if (memo.held === pending) delete memo.held })
    return pending
  }
}

/**
 * Classifies a process call by its exact shape, after git's global options.
 * @param argv - The command line.
 * @returns Shared for the branch-tip listing, the shared git reads and the inventoried gh reads; unshared for the other inventoried reads;
 * write for anything else.
 */
function classifyRun(argv: string[]): RunClass {
  const [program = '', ...args] = argv
  if (program === 'git') return classifyGit(args)
  if (program === 'env') {
    const git = args.indexOf('git')
    const isPathspec = git > 0 && args.slice(0, git).every(arg => pathspecEnv.has(arg))
    return isPathspec && classifyGit(args.slice(git + 1)) === 'shared' && readCommand(args.slice(git + 1))[0] === 'diff' ? 'unshared' : 'write'
  }
  if (program === 'gh') return isGhRead(args) ? 'shared' : 'write'
  if (program === 'realpath') return args.length === 3 && args[0] === '-m' && args[1] === '--' ? 'unshared' : 'write'
  if (program === 'readlink') return args.length === 1 ? 'unshared' : 'write'
  if (program === 'herdr') {
    const isList = args.length === 2 && args[0] === 'workspace' && args[1] === 'list' || args.length === 4 && args[0] === 'pane' && args[1] === 'list' && args[2] === '--workspace'
    return isList ? 'unshared' : 'write'
  }
  if (program === 'perl') {
    const script = args[0] ?? ''
    if (script.endsWith('/scripts/git-discovery.pl') && args.length === 1) return 'unshared'
    return script.endsWith('/scripts/host-lock.pl') && args.length === 3 && args[1] === 'list' ? 'unshared' : 'write'
  }
  return 'write'
}

/**
 * Classifies a git call by its subcommand and arguments.
 * @param args - The arguments after `git`.
 * @returns Its class.
 */
function classifyGit(args: string[]): RunClass {
  const [command = '', ...rest] = readCommand(args)
  if (command === 'for-each-ref') return rest.length === 1 && rest[0] === branchTips ? 'shared' : 'unshared'
  if (sharedGit.includes(command)) return 'shared'
  if (command === 'worktree') return rest.length === 2 && rest[0] === 'list' && rest[1] === '--porcelain' ? 'shared' : 'write'
  // why: two operands, or -d, make symbolic-ref write the ref, and -w makes hash-object write the object.
  if (command === 'symbolic-ref') return rest.length === 2 && rest[0] === '-q' && !rest[1]?.startsWith('-') ? 'unshared' : 'write'
  if (command === 'hash-object') return rest.length === 1 && rest[0] === '--stdin' ? 'unshared' : 'write'
  return ['show-ref', 'log', 'ls-tree'].includes(command) ? 'unshared' : 'write'
}

/**
 * Skips git's global options, which name where and how git runs, not what it does.
 * @param args - The arguments after `git`.
 * @returns The subcommand and its arguments.
 */
function readCommand(args: string[]): string[] {
  const index = args.findIndex((arg, at) => arg !== '--no-optional-locks' && !['-C', '-c'].includes(arg) && !['-C', '-c'].includes(args[at - 1] ?? ''))
  return index < 0 ? [] : args.slice(index)
}

/**
 * Tells an inventoried gh read: a GraphQL query, given only `-F`/`-f` pairs and ending in its query document, or the login read.
 * @param args - The arguments after `gh`.
 * @returns Whether the call only reads.
 */
function isGhRead(args: string[]): boolean {
  if (args.length === 4 && args[0] === 'api' && args[1] === 'user' && args[2] === '--jq' && args[3] === '.login') return true
  if (args[0] !== 'api' || args[1] !== 'graphql') return false
  const pairs = args.slice(2)
  const query = pairs.at(-1) ?? ''
  return pairs.length > 0 && pairs.length % 2 === 0 && pairs.every((arg, at) => at % 2 === 1 || arg === '-F' || arg === '-f')
    && pairs.at(-2) === '-f' && query.startsWith('query=query(') && !/\bmutation\b/.test(query)
}
