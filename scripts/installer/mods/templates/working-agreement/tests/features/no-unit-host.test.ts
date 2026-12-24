import { expect } from 'claude-code/testing'
import { buildWriteCall } from '../support/builders'
import { callModel, callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, markSpawned, root } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

const integration = 'chore/799-integrate-milestone'
const unitBranch = 'fix/12-broken-thing'

/**
 * Builds the main checkout of a milestone whose integration branch exists, and the unit branch of issue 12 cut from it.
 * @returns The checkout, on the default branch.
 */
const milestone = (): Checkout => ({
  branch: 'main',
  graph: { commits: { m0: { parents: [], files: {} }, i1: { parents: ['m0'], files: { a: '1' } } },
    refs: { main: 'm0', 'origin/main': 'm0', [integration]: 'i1', [unitBranch]: 'i1' } },
  worktrees: { [root]: { branch: 'main' } },
})

/**
 * Declares a Fix of issue 12, a sub-issue of the integration issue, which a coordinator once spawned.
 * @param options - Options added to the world's.
 * @returns The world's options.
 */
const spawnedFixOn12 = (options: Options): Options => ({
  session: { flow: 'fix', issues: [12], info: { 12: { title: 'fix(x): broken thing', labels: ['ready-for-agent'] } } },
  issueLabels: { 12: ['ready-for-agent'] }, parents: { 12: 799 }, ...options,
})

/**
 * Reads the refusal of a write on main in a world where issue 12 was spawned.
 * @param $ - The engine.
 * @param world - The world.
 * @returns The refusal's text.
 */
async function refuseWriteOnMain($: Parameters<typeof callModel>[0], world: World): Promise<string> {
  await world.ready
  markSpawned(world, [12], 'unit-12')
  return (await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? ''
}

// contract: with no unit host the core's tools answer as inside one: a flow is declared and an argv runs
test('with no unit host declare_flow and run answer as they do inside herdr', async ($, on) => {
  createWorld(on, { branch: 'feat/x' }, { herdrEnv: {} })
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [] })).isError).toBe(false)
  expect((await callModTool($, 'run', { argv: ['true'] })).isError).toBe(false)
})

for (const [name, herdrEnv] of [['inside herdr', inside], ['with no unit host', {}]] as const) {
  // contract: an issue's existing unit branch is found by its name, never through its host workspace, so the default-branch refusal names it and gives the git form wherever the session runs
  test(`${name} a write on main names #12's existing unit branch and the git worktree form`, async ($, on) => {
    const deny = await refuseWriteOnMain($, createWorld(on, milestone(), spawnedFixOn12({ herdrEnv })))
    expect(deny).toContain(`#12's unit branch is already ${unitBranch}: \`git -C ${root} worktree add <path> ${unitBranch}\``)
    expect(deny).not.toContain('herdr')
  })
}
