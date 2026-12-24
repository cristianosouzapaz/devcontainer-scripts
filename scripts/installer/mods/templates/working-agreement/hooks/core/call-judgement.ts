import { readBaseBranch, runGit } from '../lib/git'
import { describeReadFailure } from '../domain/read-direction'
import { deny } from '../domain/verdicts'
import type { Verdict } from '../domain/verdicts'
import { toStringOrEmpty } from '../lib/json'
import { normalizePath, toRepoRelative } from '../lib/paths'
import type { ProcessPort } from '../lib/process'
import type { EnginePort } from './engine-port'
import { describeLanded, readLanding } from './decision-branch'
import { describeLandingAdvice } from './landing-advice'
import { createReadPort } from './read-port'
import { readDeclarations } from './record-declarations'
import { readCommonDir, recordsPath } from './record-paths'
import { readGit } from './repository-pure'
import { configPath } from './verify-config'

interface PlacedPath { path: string; directory: string }

/**
 * Refuses file-tool writes on the session repository's default branch, on a landed decision branch, or to its records, and on the default
 * branch of another repository's checkout that carries the working agreement.
 * @param engine - The engine calls.
 * @param args - The tool's input.
 * @returns The path's verdict, independent of flows and overrides; an allow marks a write into the session's repository.
 */
export async function judgeToolCall(engine: EnginePort, args: Record<string, unknown>): Promise<Verdict> {
  const port = createReadPort(engine)
  const input = toStringOrEmpty(args.file_path ?? args.notebook_path)
  if (!input.startsWith('/')) return deny('a file write requires an absolute path', 'pass an absolute path, then retry')
  // why: a git that cannot run rejects here, even for scratch files, so the tool.call catch fails closed.
  const commonRead = await readCommonDir(port)
  // read site: call-judgement.judgeToolCall.common
  if (commonRead.kind === 'unreadable') throw new Error(`cannot judge the file write: ${describeReadFailure(commonRead.failure)}`)
  if (commonRead.kind === 'absent') return { decision: 'allow' }
  const common = commonRead.value
  const sessionCommon = (await placePath(port, common)).path
  const records = (await placePath(port, recordsPath(sessionCommon))).path
  const resolved = await placePath(port, input)
  // why: folding a missing tail's '..' may enter a different existing checkout, so the folded path is placed again.
  const placed = resolved.path === input ? resolved : await placePath(port, resolved.path)
  if (toRepoRelative(placed.path, records) !== null) {
    return deny("the agent cannot write the mod's records", "Verify config approval is the user's, from their own terminal")
  }
  const run = await runGit(port.processes, ['-C', placed.directory, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'])
  // why: a path outside a checkout (including inside git metadata) has no top level to judge.
  if (run.exitCode !== 0) return { decision: 'allow' }
  const [otherCommon, root] = run.stdout.trim().split('\n')
  if (!otherCommon || !root) throw new Error('cannot locate the file checkout')
  if ((await placePath(port, otherCommon)).path !== sessionCommon) return judgeOtherRepository(port, root, placed.path)
  const ignored = await runGit(port.processes, ['-C', root, 'check-ignore', '--', placed.path])
  if (ignored.exitCode === 0) return { decision: 'allow' }
  if (ignored.exitCode !== 1) throw new Error('cannot check ignored paths')
  const write = { decision: 'allow' as const, isRepositoryWrite: true as const, path: toRepoRelative(placed.path, root) ?? placed.path }
  const head = await runGit(port.processes, ['-C', root, 'symbolic-ref', '-q', 'HEAD'])
  if (head.exitCode === 1) return write
  if (head.exitCode !== 0) throw new Error('cannot read the checkout branch')
  const read = await readGit(port)
  // read site: call-judgement.judgeToolCall
  if (read.kind === 'unreadable') throw new Error(`cannot read the default branch: ${describeReadFailure(read.failure)}`)
  if (read.kind === 'absent') throw new Error('cannot read the default branch')
  const git = read.value
  const branch = head.stdout.trim().replace(/^refs\/heads\//, '')
  if (branch === git.base) return deny(`writing on the default branch (${git.base})`, await describeLandingAdvice(engine, root, git.base))
  const landed = await findLanded(engine, root, branch)
  return landed ? deny(`writing on a landed decision branch (${branch})`, `${landed}; ${await describeLandingAdvice(engine, root, git.base)}`) : write
}

/**
 * Refuses a write into another repository's checkout that carries the working agreement and has that repository's default branch checked out.
 * @param port - The engine calls.
 * @param root - The checkout's top level.
 * @param path - The resolved target path.
 * @returns The verdict; an allow never marks a write into the session's repository, so the session's own gates stay off it.
 * @throws When a read fails, so the write is refused rather than judged on a guess.
 */
async function judgeOtherRepository(port: EnginePort, root: string, path: string): Promise<Verdict> {
  if (!await port.files.exists(`${root}/${configPath}`)) return { decision: 'allow' }
  const ignored = await runGit(port.processes, ['-C', root, 'check-ignore', '--', path])
  if (ignored.exitCode === 0) return { decision: 'allow' }
  if (ignored.exitCode !== 1) throw new Error(`cannot check ignored paths in ${root}`)
  const head = await runGit(port.processes, ['-C', root, 'symbolic-ref', '-q', 'HEAD'])
  if (head.exitCode === 1) return { decision: 'allow' }
  if (head.exitCode !== 0) throw new Error(`cannot read the branch of ${root}`)
  const processes: ProcessPort = { ...port.processes, run: (argv, options) => port.processes.run(argv[0] === 'git' ? ['git', '-C', root, ...argv.slice(1)] : argv, options) }
  const base = await readBaseBranch(processes)
  if (base.kind === 'unreadable') throw new Error(`cannot read the default branch of ${root}: ${describeReadFailure(base.failure)}`)
  const branch = head.stdout.trim().replace(/^refs\/heads\//, '')
  return branch === base.value ? deny(`writing on the default branch (${base.value}) of ${root}`, `cut a branch there first: git -C ${root} switch -c <name>`) : { decision: 'allow' }
}

/**
 * Finds whether a checkout's branch is a landed decision branch of a unit declared on it, so a successor that never declares is stopped too.
 * @param engine - The engine calls.
 * @param root - The checkout's top level.
 * @param branch - Its branch.
 * @returns The landed wording, or null when no unit declared on the branch has landed.
 * @throws When a declaration or a git read fails, so the write is refused rather than judged on a guess.
 */
async function findLanded(engine: EnginePort, root: string, branch: string): Promise<string | null> {
  const declared = (await readDeclarations(engine, { branch })).filter(record => record.identity.branch === branch)
  if (!declared.length) return null
  const tip = await runGit(engine.processes, ['-C', root, 'rev-parse', 'HEAD'])
  if (tip.exitCode !== 0) throw new Error('cannot read the checkout tip')
  for (const { identity } of declared) {
    const landing = await readLanding(engine, identity, tip.stdout.trim())
    if (!landing.isOk) throw new Error(landing.error)
    if (landing.value) return describeLanded(identity.issues, landing.value)
  }
  return null
}

// why: paths are resolved before folding '..' because a symlink can change which parent that component names.
/**
 * Resolves write targets through existing ancestors so newly created paths can be gated.
 * @param port - The engine calls.
 * @param path - The absolute target path.
 * @returns The resolved path and existing containing directory, rejecting unresolved paths.
 */
async function placePath(port: EnginePort, path: string): Promise<PlacedPath> {
  // why: a write may create the path, so a missing one is not an error.
  const stat = await port.files.stat(path).catch(() => undefined)
  if (stat) {
    if (!stat.realPath) throw new Error('cannot resolve the write path')
    return { path: stat.realPath, directory: stat.kind === 'dir' ? stat.realPath : stat.realPath.slice(0, stat.realPath.lastIndexOf('/')) || '/' }
  }
  const cut = path.lastIndexOf('/')
  if (cut < 0 || path === '/') throw new Error('cannot resolve the write path')
  const ancestor = await placePath(port, path.slice(0, cut) || '/')
  return { path: normalizePath(`${ancestor.path}/${path.slice(cut + 1)}`, '/'), directory: ancestor.directory }
}
