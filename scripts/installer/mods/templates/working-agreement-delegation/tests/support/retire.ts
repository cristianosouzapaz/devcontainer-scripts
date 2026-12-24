import type { On } from 'claude-code'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import { coordinator } from './builders'
import { answerLabels, issueStartFields } from './hierarchy'
import { inside, readRevision } from './helpers'
import { defaultIssueLabels } from './issue-github'
import { createHerdr } from './herdr'
import type { HerdrHost, HerdrWorkspace } from './herdr'
import { buildScope, common, createTestPort, createWorld, declarationFile, markSpawned, records, scopeFile } from './world'
import type { Checkout, Graph, Options, World } from './world'

/**
 * How the fake herdr treats the unit's workspace: its path, a hook run as it closes it, whether the close leaves the session running, and
 * whether herdr holds no workspace of the unit at all.
 */
export interface Host { path?: string; onClose?: () => void; isCloseIgnored?: boolean; isAbsent?: boolean }

/** A retirement scene: its world, its repository, the unit's session id and the workspaces the fake herdr lists. */
export interface Scene { world: World; checkout: Checkout; session: string; workspaces: HerdrWorkspace[] }

/** The branch of the unit being retired. */
export const branch = 'feat/12-redo-the-unit'
/** The unit's worktree, checked out on its branch. */
export const worktree = `/wt/${branch}`
/** The Claude configuration directory the fake host uses. */
export const claudeDir = '/claude'
/** The directory holding the unit session's transcripts. */
export const transcripts = `${claudeDir}/projects/-wt-feat-12-redo-the-unit`
// why: a retirement stamps with the world's clock, which starts at the epoch.
/** The timestamp a retirement puts in the name of the checkout it moves aside. */
export const stamp = '19700101T000000Z'
/** The path a retirement moves the unit's checkout aside to. */
export const aside = `${worktree}.retired-${stamp}`
/** The spawn lock the retirement holds. */
export const spawnLock = `${records}/locks/spawn`
/** The directory a retirement moves the unit's mailbox boxes into. */
export const mailArchive = `${records}/retired/12-${stamp}-mail`

/**
 * Acts as a running unit session's mod acknowledging the mail that reached its mailbox.
 * @param mail - The world's files.
 */
function acknowledgeMail(mail: Map<string, string>): void {
  for (const path of [...mail.keys()].filter(each => /\/mail\/12_[0-9a-f]{16}\/new\//.test(each))) {
    mail.set(path.replace('/new/', '/cur/'), mail.get(path) ?? '')
    mail.delete(path)
  }
}

/**
 * Answers the issue read spawn makes and the comment a retirement posts.
 * @param args - The gh arguments.
 * @returns The answer, or undefined for the world's modelled ones.
 */
export const github: NonNullable<Options['gh']> = args => {
  if (args[0] === 'issue' && args[1] === 'comment') return { stdout: 'https://github.com/o/r/issues/12#issuecomment-9\n' }
  if (args[0] === 'api' && args[1] === 'repos/{owner}/{repo}/labels') return { stdout: defaultIssueLabels.join('\n') }
  const query = args.find(arg => arg.startsWith('query=') && (arg.includes(issueStartFields) || /issue\(number:12\)\{title\}/.test(arg)))
  if (!query) return undefined
  return { stdout: JSON.stringify({ data: { repository: { issue: { state: 'OPEN', title: 'feat(mod): redo the unit', ...answerLabels(['ready-for-agent']) } } } }) }
}

/**
 * Builds main on m0 and issue 12's unit branch one commit past it, checked out in its own worktree with an untracked file.
 * @param graph - Fields replacing the graph's defaults.
 * @returns The coordinator's checkout on main.
 */
export const repository = (graph: Partial<Graph> = {}): Checkout => ({
  branch: 'main',
  graph: { commits: { m0: { parents: [], files: {} }, u1: { parents: ['m0'], files: { a: '1' } } },
    refs: { main: 'm0', 'origin/main': 'm0', [branch]: 'u1' }, created: { [branch]: 'main' }, ...graph },
  worktrees: { '/repo': { branch: 'main' }, [worktree]: { branch, dirty: { 'src/new.ts': 'new' } } },
})

/**
 * Creates a coordinator inside herdr with issue 12's spawned unit: its workspace, session mirror, declaration, spawn record and transcript.
 * @param on - The test's hook registration.
 * @param options - Options replacing the coordinator defaults.
 * @param checkout - The repository.
 * @param host - How herdr treats the unit's workspace.
 * @returns The scene.
 */
export async function createScene(on: On, options: Options = {}, checkout = repository(), host: Host = {}): Promise<Scene> {
  const workspaces: HerdrWorkspace[] = host.isAbsent ? [] : [{ id: 'w1', label: 'wa-spawn:12', path: host.path ?? worktree, agent: { status: 'idle', name: 'issue-12' } }]
  const holder: { world?: World } = {}
  const unit = { isLive: false }
  // why: an agent start marks the unit's session as running, and its initial prompt is its first turn, which takes the mail it names.
  const herdr: HerdrHost = { workspaces, checkout, isCloseIgnored: host.isCloseIgnored, onClose: host.onClose, onStart: () => { unit.isLive = true },
    onPrompt: () => { if (holder.world) acknowledgeMail(holder.world.files) } }
  const world = createWorld(on, checkout, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: claudeDir },
    herdrReply: createHerdr(herdr), gh: github,
    beforeRun: () => { if (unit.isLive && holder.world) acknowledgeMail(holder.world.files) }, ...options })
  holder.world = world
  await world.ready
  const session = await deriveSessionId(common, 12)
  const identity = { branch, issues: [12] }
  world.files.set(`${records}/s/${session}.json`, JSON.stringify({ ...world.sessions.get('sid'), role: undefined, sessionId: session, info: {},
    unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [] }] }))
  world.files.set(await declarationFile(identity), JSON.stringify({ v: 1, identity, flow: 'small-feature' }))
  markSpawned(world, [12], session, host.isAbsent ? undefined : () => host.path ?? worktree)
  world.files.set(`${transcripts}/${session}.jsonl`, '{}\n')
  return { world, checkout, session, workspaces }
}

/**
 * Delegates issues to the scene's coordinator.
 * @param world - The world.
 * @param issues - The delegated issues.
 */
export const delegate = (world: World, issues: number[]): void => { world.files.set(scopeFile('sid'), buildScope('sid', issues)) }

/**
 * Tells whether the scene's unit is still in place: its branch, worktree, records and transcript.
 * @param scene - The scene.
 * @returns Whether nothing of it was removed.
 */
export async function isIntact(scene: Scene): Promise<boolean> {
  return await readRevision(scene.world, branch) === 'u1' && !!scene.checkout.worktrees?.[worktree] && scene.world.files.has(`${records}/spawn/12.json`)
    && scene.world.files.has(`${transcripts}/${scene.session}.jsonl`)
}

/**
 * Lists the commands a retirement must never issue: a worktree removal, by git or herdr, and a forced branch deletion.
 * @param world - The world.
 * @returns The deleting commands it ran.
 */
export const listDeletions = (world: World): string[] => world.runs.filter(run => /^(?:git|herdr) .*(?:worktree remove|branch -D)/.test(run))

/**
 * Fails a process whose argv, joined, contains the given text, once the faults are armed.
 * @param armed - Whether the faults are armed.
 * @param text - The text.
 * @param answer - The process's answer.
 * @returns The failRun option.
 */
export const failing = (armed: () => boolean, text: string, answer: { exitCode: number; stdout?: string; stderr?: string } = { exitCode: 1, stderr: 'fatal: injected' }): Options['failRun'] =>
  argv => armed() && argv.join(' ').includes(text) ? answer : undefined

/**
 * Lists the files under the unit mailboxes.
 * @param world - The world.
 * @returns The paths, sorted.
 */
export const listMail = (world: World): string[] => [...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`)).sort()

/**
 * Performs one step a stopped retirement lists, as the user finishing it by hand would: its git commands, a box move or a removal.
 * @param world - The world.
 * @param step - The step's text, without its number.
 * @returns Once the step is done.
 */
export async function finishByHand(world: World, step: string): Promise<void> {
  const commands = [...step.matchAll(/`(git [^`]+)`/g)].map(match => match[1] ?? '')
  for (const command of commands) {
    const argv = [...command.matchAll(/'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2] ?? '')
    const ran = await createTestPort(world).processes.run(argv, { timeoutMs: 5000 })
    if (ran.exitCode !== 0) throw new Error(`${command} exited ${ran.exitCode}: ${ran.stderr}`)
  }
  if (commands.length) return
  const move = /^move mailbox box (\S+) into (\S+): /.exec(step)
  const removal = /^(?:last, )?remove (?:the spawn record )?(\S+)$/.exec(step)
  if (move) {
    const [, box = '', into = ''] = move
    const name = box.split('/').at(-1) ?? ''
    for (const path of [...world.files.keys()].filter(each => each.startsWith(`${box}/`))) {
      world.files.set(`${into}/${name}${path.slice(box.length)}`, world.files.get(path) ?? '')
      world.files.delete(path)
    }
    for (const directory of [...world.directories].filter(each => each === box || each.startsWith(`${box}/`))) world.directories.delete(directory)
    return
  }
  if (!removal) throw new Error(`no hand step for: ${step}`)
  world.files.delete(removal[1] ?? '')
}
