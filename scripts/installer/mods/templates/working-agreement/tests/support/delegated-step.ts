import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { takeMail } from '../../hooks/core/mail-delivery'
import { createEmptySession } from '../../hooks/domain/records'
import { diagnoseRuns, noFlow } from './builders'
import { callModTool, enterOwnPrompt, inside } from './helpers'
import { createIssueGithub } from './issue-github'
import type { IssueGithub } from './issue-github'
import { become, mailBox, mailNudge, readBox, unitAt } from './mail'
import type { Mail } from './mail'
import { createModuleHarness, newProcess, reloadModule } from './reload'
import type { ModuleHarness } from './reload'
import { seedUnit } from './parallel-worktrees'
import { buildScope, coordinatorHost, createWorld, markSpawned, records, scopeFile } from './world'
import type { Options, World } from './world'

/** The world of one test: the unit session, the coordinator's chat beside it, and the fake GitHub both post to. */
export interface Arranged { world: World; github: IssueGithub }

/** The session id of the coordinator chat that delegates the unit. */
export const coordinator = 'coord'
/** The mailbox of the unit of issue 3. */
export const unitBox = mailBox(3)
/** The coordinator's mailbox. */
export const coordinatorBox = mailBox(`coordinator-${coordinator}`)
/** The unit's diagnosis comment on issue 3. */
export const diagnosis = { issue: 3, url: 'https://github.com/o/r/issues/3#issuecomment-900', body: 'Cause: x. Red: ./check', createdAt: new Date(3).toISOString() }
/** The reason a skip of Diagnose gives. */
export const reason = 'no command reproduces it'
/** The Choice of a decision to skip Diagnose. */
export const skipChoice = '/flow skip diagnose'
/** The Choice of a decision to approve the diagnosis on its red. */
export const approveChoice = `/flow approve ${diagnosis.url} on red \`./check\``
/** The decision fields every relaying tool takes. */
export const decisionFields = { alternatives: '- none', cost: 'low' }
/** The arguments of a plain approve_unit of the diagnosis. */
export const approveArgs = { number: 3, kind: 'approve', diagnosis: diagnosis.url, red: './check', ...decisionFields, reason: 'The red ./check fails for the cause the diagnosis names.' }
const closing = { number: 5, state: 'OPEN', headRefName: 'feature', isCrossRepository: false, baseRepository: { nameWithOwner: 'owner/repo' } }

/** An amendment to an approved fix. */
export const amendment = 'Amendment A: compose the switch once.'
/** The line a done carries once its decision's Choice is shown to the agent. */
export const shownLine = 'its decision\'s Choice is shown to the agent with this outcome'
/** The line that opens a decision's Choice shown to the agent. */
export const beginMarker = '===== BEGIN Choice of delegated decision'
/** What git answers in a corrupt repository, which the discovery script cannot prove absent. */
export const corrupt = 'fatal: not a git repository (or any of the parent directories): .git'

// why: each test's world gets its own harness, so one test's reloads and pids never reach another's.
const harnesses = new WeakMap<World, ModuleHarness>()

/**
 * Builds the unit session spawn started for issue 3, delegated by the coordinator chat `coord` beside it: at Diagnose of a Fix, with a red run
 * and its diagnosis comment, or with no flow yet.
 * @param on - The test's hook registration.
 * @param unit - The unit's state.
 * @param changes - Further world options.
 * @param runs - The unit's recorded runs.
 * @returns The world, in the unit's session, and the fake GitHub.
 */
export async function arrange(on: Parameters<typeof createWorld>[0], unit: 'fix' | 'none' = 'fix', changes: Options = {}, runs = [diagnoseRuns[0]!]): Promise<Arranged> {
  const github = createIssueGithub({ issues: { 3: { labels: ['ready-for-agent'] } } })
  github.comments.push({ ...diagnosis })
  const world = unit === 'fix'
    ? createWorld(on, { branch: 'fix/3-bug' }, { session: { flow: 'fix', issues: [3], info: { 3: { title: 'bug', labels: ['ready-for-agent'] } } },
      unit: { runs }, gh: github.gh, ...changes })
    // why: a coordinator runs inside herdr, where the unit's workspace tells its branch before the unit declares.
    : createWorld(on, { branch: 'feature', ahead: 2 }, { session: noFlow, gh: github.gh, closingPrs: { 3: [closing] }, herdrEnv: inside, ...changes })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [3]))
  markSpawned(world, [3])
  // why: the coordinator acts only on a unit session that runs, which its host record shows.
  world.files.set(`${records}/host/sid.json`, JSON.stringify(coordinatorHost))
  world.seedChat(coordinator, { ...createEmptySession(coordinator), role: 'coordinator' })
  if (unit === 'fix') await seedUnit(world, 'sid', { branch: 'fix/3-bug', issues: [3] }, { runs }, 'fix')
  return { world, github }
}

/**
 * Builds a delegated decision's body.
 * @param choice - The Choice text.
 * @param why - The Reason text.
 * @returns The markdown.
 */
export const decisionBody = (choice: string, why: string): string =>
  `## Delegated decision\n\n### Question\nWhich step?\n\n### Alternatives considered\n- none\n\n### Choice\n${choice}\n\n### Reason\n${why}\n\n### Cost of going back\nlow`

/**
 * Records skip_unit's decision for issue 3 with no step message left to apply: the step it sent is taken out of the unit's mailbox.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The decision's URL.
 */
export async function recordSkipDecision($: Engine, world: World): Promise<string> {
  const step = await relaySkip($, world)
  world.files.delete(`${unitBox}/new/${step.id}.1.json`)
  return step.refs[0]!
}

/**
 * Calls approve_unit from the coordinator for issue 3's diagnosis.
 * @param $ - The engine.
 * @param world - The world, left in the coordinator's session.
 * @returns The tool's answer.
 */
export async function approveAsCoordinator($: Engine, world: World): ReturnType<typeof callModTool> {
  become(world, coordinator)
  return callModTool($, 'approve_unit', approveArgs)
}

/**
 * Reads the done the unit's mod sent the coordinator for a step.
 * @param world - The world.
 * @param id - The step's id.
 * @returns The done, if any.
 */
export const readDone = (world: World, id: string): Mail | undefined => readBox(world, coordinatorBox, 'new').find(mail => mail.kind === 'done' && mail.in_reply_to === id)

/**
 * Reviews a decision as not applied from the user's own session, which the mod accepts only where this clone's record says not applied.
 * @param $ - The engine.
 * @param world - The world, left in the user's session.
 * @param url - The decision's URL.
 * @returns The tool's answer.
 */
export async function reviewNotApplied($: Engine, world: World, url: string): ReturnType<typeof callModTool> {
  world.seedChat('user', createEmptySession('user'))
  world.chat.id = 'user'
  const issue = Number(/\/issues\/(\d+)#/.exec(url)?.[1])
  return callModTool($, 'issue_comment', { number: issue, body: `## Delegated review\n\n### Decision\n${url}\n\n### Outcome\nnot applied` })
}

/**
 * Expects a decision to be claimed by a session, as a later step about it is refused naming that claim.
 * @param $ - The engine.
 * @param world - The world, left in the unit's session.
 * @param decision - The decision's URL.
 * @param session - The session expected to hold the claim.
 */
export async function expectClaimed($: Engine, world: World, decision: string, session: string): Promise<void> {
  deliverStep(world, `/flow skip diagnose ${reason}`, [decision])
  become(world, 'sid')
  expect(await enterOwnPrompt($, mailNudge)).toContain(`refused: ${decision} was already claimed by ${session} for step `)
}

/**
 * Writes a step message straight into the unit's mailbox, as no tool of the mod would.
 * @param world - The world.
 * @param body - The step command.
 * @param refs - The decision's URL first.
 * @param from - The sender's address.
 * @returns The message's id.
 */
export function deliverStep(world: World, body: string, refs: string[], from = `coordinator-${coordinator}`): string {
  const id = `forged-${readBox(world, unitBox, 'new').length + readBox(world, unitBox, 'cur').length}`
  world.files.set(`${unitBox}/new/${id}.1.json`, JSON.stringify({ v: 2, id, kind: 'step', from, to: unitAt(3), issue: 3, in_reply_to: '', seq: 1,
    created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body, refs, author: 'agent', options: [] }))
  return id
}

/**
 * Relays a skip of Diagnose with skip_unit, which records its own decision, and reads the step message it sent.
 * @param $ - The engine.
 * @param world - The world.
 * @param why - The skip's reason.
 * @returns The step message; its first ref is the decision's URL.
 */
export async function relaySkip($: Engine, world: World, why: string = reason): Promise<Mail> {
  become(world, coordinator)
  const relayed = await callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason: why, ...decisionFields })
  expect(relayed.isError).toBe(false)
  return readBox(world, unitBox, 'new').find(mail => mail.kind === 'step')!
}

/**
 * Counts the skips of Diagnose the unit's records hold: the step's effect.
 * @param world - The world.
 * @returns How many times the skip was applied.
 */
export const countSkips = (world: World): number => (world.sessions.get('sid')?.units ?? []).flatMap(unit => unit.skips ?? []).filter(skip => skip.step === 'diagnose').length

/**
 * Counts the dones the unit's mod sent the coordinator for a step.
 * @param world - The world.
 * @param id - The step's id.
 * @returns How many are in the coordinator's mailbox, read or not.
 */
export const countDones = (world: World, id: string): number =>
  [...readBox(world, coordinatorBox, 'new'), ...readBox(world, coordinatorBox, 'cur')].filter(mail => mail.kind === 'done' && mail.in_reply_to === id).length

/**
 * Writes the terms section a step's decision's Choice is shown in.
 * @param decision - The decision's URL.
 * @param choice - The Choice, verbatim.
 * @returns The markers with the Choice between them.
 */
export const termsSection = (decision: string, choice: string): string =>
  `===== BEGIN Choice of delegated decision ${decision} =====\n${choice}\n===== END Choice of delegated decision ${decision} =====`

/**
 * Words the end of a done whose Choice is not shown.
 * @param why - Why it is not shown.
 * @returns The done's last line, with its period.
 */
export const notShownEnd = (why: string): string => `; its decision's Choice is not shown (${why}).`

/**
 * Counts the terms sections a context holds.
 * @param context - The context.
 * @returns How many BEGIN markers it holds.
 */
export const countSections = (context: string): number => context.split(beginMarker).length - 1

/**
 * Gives the world the reload harness its recovery tests run the mod in, built on first use: the module instance of this test file stands
 * for each module a reload or a new process evaluates, while the engine's instance keeps its memory.
 * @param world - The world.
 * @returns The harness.
 */
function harnessOf(world: World): ModuleHarness {
  const known = harnesses.get(world)
  if (known) return known
  const stat = world.files.get('/proc/self/stat')
  const harness = createModuleHarness(world)
  // why: the harness names its process as it is built, which starts no new process, so the one the test ran in stays until newProcess.
  if (stat === undefined) world.files.delete('/proc/self/stat')
  else world.files.set('/proc/self/stat', stat)
  harnesses.set(world, harness)
  return harness
}

/**
 * Starts the mod over in the unit's session through the reload harness: module memory starts over in both kinds and the records on disk
 * stay; a new process also runs as a new pid with a new start time and none of the process state the host held.
 * @param world - The world.
 * @param kind - A reload or a new process.
 * @returns Once the new module's start settled.
 */
export async function restart(world: World, kind: 'reload' | 'process'): Promise<void> {
  become(world, 'sid')
  const harness = harnessOf(world)
  await (kind === 'reload' ? reloadModule(harness) : newProcess(harness))
}

/**
 * Runs an injection point of the unit through the reload harness, in the module instance {@link restart} starts over; a test that
 * restarts runs every unit injection point here, since the engine's store and the harness's never share the unit's record.
 * @param world - The world.
 * @param isOnce - Whether it blocks, as a Stop, a deny or a compaction does.
 * @returns The block, empty when none.
 */
export async function inject(world: World, isOnce = false): Promise<string> {
  become(world, 'sid')
  return (await takeMail(harnessOf(world).port, isOnce)).block ?? ''
}

/**
 * Ends the unit's turn and reads the block its Stop returned.
 * @param $ - The engine.
 * @param world - The world.
 * @param isActive - Whether a Stop already blocked this turn.
 * @returns The block, empty when none.
 */
export async function stopTurn($: Engine, world: World, isActive: boolean): Promise<string> {
  become(world, 'sid')
  return (await $.classic.Stop({ stop_hook_active: isActive, background_tasks: [] } as never) as { block?: string }).block ?? ''
}

/**
 * Builds the call that relays a step with a coordinator's tool, an approval with an amendment.
 * @param tool - The tool.
 * @returns The tool's arguments.
 */
export function relayArgs(tool: 'approve_unit' | 'skip_unit' | 'follow_up_unit'): Record<string, unknown> {
  if (tool === 'approve_unit') return { ...approveArgs, amendments: amendment }
  return tool === 'skip_unit' ? { number: 3, step: 'diagnose', reason, ...decisionFields } : { number: 3, issue: 3, reason: 'The PR is open.', ...decisionFields }
}

/**
 * Fails the git common-directory read as a corrupt repository does, once armed.
 * @param fault - Whether the read fails yet.
 * @param fault.isArmed - True once the read fails.
 * @returns The world's failRun.
 */
export function failCommonDir(fault: { isArmed: boolean }): NonNullable<Options['failRun']> {
  return argv => fault.isArmed && argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'
    ? { exitCode: 128, stderr: corrupt } : undefined
}
