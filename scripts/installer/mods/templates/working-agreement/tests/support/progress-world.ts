import type { On } from 'claude-code'

import type { ProgressModel } from '../../types'
import { describeNodeState } from '../../hooks/domain/progress-model'
import { refreshProgress } from '../../hooks/core/progress-publish'
import { renewModuleState } from '../../hooks/lib/module-state'
import { coordinator } from './builders'
import { inside } from './helpers'
import { createHerdr } from './herdr'
import { answerHierarchy } from './hierarchy'
import type { TreeIssue, TreeOptions } from './hierarchy'
import type { ExpectedModel, ProgressCase } from './progress-fixtures'
import { createTestPort, createWorld } from './world'
import type { Checkout, Options, World } from './world'

/**
 * Builds a case's repository as the world's git: every commit with no files, its subject kept, the main checkout on `main`.
 * @param progressCase - The case.
 * @returns The checkout.
 */
export function buildCheckout(progressCase: Pick<ProgressCase, 'graph'>): Checkout {
  const { commits, refs, created, moved, cuts } = progressCase.graph
  return { branch: 'main', worktrees: { '/repo': { branch: 'main' } },
    graph: { commits: Object.fromEntries(Object.entries(commits).map(([sha, commit]) => [sha, { parents: commit.parents, files: {}, subject: commit.subject }])),
      refs: { ...refs, 'origin/main': refs.main ?? 'm0' }, created, moved, cuts } }
}

/**
 * Builds a case's GitHub as the world's gh answers.
 * @param progressCase - The case.
 * @param options - How the fake hierarchy pages and breaks its answers.
 * @returns The gh answer.
 */
export function buildGithub(progressCase: Pick<ProgressCase, 'issues'>, options: TreeOptions = {}): NonNullable<Options['gh']> {
  const issues: Record<number, TreeIssue> = Object.fromEntries(Object.entries(progressCase.issues).map(([number, issue]) => [number, {
    state: issue.state ?? 'OPEN', stateReason: issue.stateReason ?? (issue.state === 'CLOSED' ? 'COMPLETED' : null), labels: issue.labels ?? [], parent: issue.parent ?? null,
    blockedBy: issue.blockedBy ?? [], ...issue.milestone ? { milestone: issue.milestone } : {} }]))
  return answerHierarchy(issues, options)
}

/**
 * Creates a coordinator's world of a case.
 * @param on - The test's hook registration.
 * @param progressCase - The case.
 * @param options - World options laid over the case's.
 * @returns The world, ready.
 */
export async function createProgressWorld(on: On, progressCase: ProgressCase, options: Options = {}): Promise<World> {
  // why: the Progress flight, its gate and its caches are module state, which a new world starts empty, as a new process does.
  renewModuleState()
  const herdr: Options = progressCase.isInsideHerdr ? { herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }) } : {}
  const world = createWorld(on, buildCheckout(progressCase), { session: coordinator, gh: buildGithub(progressCase), ...herdr, ...options })
  await world.ready
  return world
}

/**
 * Takes one observation in a world and reads the model it put into the pane's slot.
 * @param world - The world.
 * @returns The model, or undefined when the observation failed.
 */
export async function observeIn(world: World): Promise<ProgressModel | undefined> {
  const port = createTestPort(world)
  const outcome = await refreshProgress(port)
  return outcome.kind === 'observed' ? (await port.readProgress())?.model ?? undefined : undefined
}

/**
 * Projects a model onto the fields a case's expected model fixes, each row's state written whole.
 * @param model - The model.
 * @returns The projection.
 */
export function projectModel(model: ProgressModel): ExpectedModel {
  return { roadmap: model.roadmap, milestone: model.milestone, trunk: model.trunk, done: model.done, total: model.total, decisionsOpen: model.decisionsOpen,
    rows: model.nodes.map(node => ({ number: node.number, section: node.section, depth: node.depth, state: node.state, text: describeNodeState(node) })) }
}
