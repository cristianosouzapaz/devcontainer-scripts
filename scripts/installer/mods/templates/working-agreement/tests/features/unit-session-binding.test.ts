import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createEmptySession } from '../../hooks/domain/records'
import { coordinator as coordinatorSession, diagnoseRuns } from '../support/builders'
import { readGateFile } from '../support/gates'
import { callModTool, inside, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, gatedCheckout, gateOptions, seedUnit, tipA, withCommit } from '../support/parallel-worktrees'
import { herdrRuns, repository, serveUnit } from '../support/spawn'
import { buildScope, coordinatorHost, createWorld, delegatedFile, markSpawned, records, scopeFile } from '../support/world'
import type { Checkout, World } from '../support/world'

/** The unit spawn started: issue 7 on its branch, in chat `sid`. */
const unit = { branch: 'feat/7-parent-work', issues: [7] }

/** The unit's diagnosis comment, after its red. */
const diagnosis = { url: 'https://github.com/o/r/issues/7#issuecomment-10', createdAt: new Date(3).toISOString(), body: 'Cause: x. Red: ./check' }

/** The coordinator chat that delegates issue 7. */
const coordinator = 'coord'

/**
 * Builds issue 7's spawned Fix unit at Diagnose in chat `sid`, which then declares issue 9 through declare_flow, on issue 7's branch after a commit or on another branch.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param isSameBranch - Whether issue 9 is declared on issue 7's branch.
 * @param declared - What the session declares through declare_flow.
 * @returns The world, moved to the coordinator chat, and the branch issue 9 was declared on.
 */
async function arrangeRebound($: Engine, on: Parameters<typeof createWorld>[0], isSameBranch: boolean,
  declared: Record<string, unknown> = { flow: 'fix', issues: [9] }): Promise<{ world: World; branch: string }> {
  const checkout: Checkout = { ...repository(), branch: unit.branch, worktrees: { '/repo': { branch: unit.branch } } }
  const world = createWorld(on, checkout, {
    // why: spawn names issue 7's branch after this title, so the branch is the one spawn would give it.
    session: { flow: 'fix', issues: [7], info: { 7: { title: 'feat(mod): parent work', labels: ['ready-for-agent'] } } }, unit: { runs: [diagnoseRuns[0]!], base: 'm0', baseBranch: 'main' },
    comments: { 7: [diagnosis] }, issues: { 7: 'OPEN', 9: 'OPEN', 10: 'OPEN' }, issueLabels: { 7: ['ready-for-agent'], 9: ['ready-for-agent'], 10: ['ready-for-agent'] },
    herdrEnv: inside, herdrReply: serveUnit([]),
  })
  await world.ready
  markSpawned(world, [7])
  world.files.set(`${records}/host/sid.json`, JSON.stringify(coordinatorHost))
  const branch = isSameBranch ? unit.branch : 'other/9-work'
  const graph = checkout.graph!
  checkout.graph = withCommit(graph, 'v1', [graph.refs[unit.branch]!], branch)
  if (!isSameBranch) Object.assign(checkout, { branch, worktrees: { '/repo': { branch } } })
  expect(await callModTool($, 'declare_flow', declared)).toEqual({ text: expect.stringContaining('Flow declared'), isError: false })
  world.chat.id = coordinator
  world.seedChat(coordinator, { ...createEmptySession(coordinator), role: 'coordinator' })
  world.files.set(scopeFile(coordinator), buildScope(coordinator, [7]))
  return { world, branch }
}

for (const [name, isSameBranch] of [['on its own branch with other issues', true], ['on another branch', false]] as const) {
  // contract: a coordinator tool never acts on another unit's records: approve_unit for an issue whose spawned session declared another unit refuses, naming the issue, the session and the identity it declares, and posts nothing
  test(`approve_unit refuses a spawned session that declared another unit ${name}`, async ($, on) => {
    const { world, branch } = await arrangeRebound($, on, isSameBranch)
    const approved = await callModTool($, 'approve_unit', { number: 7, kind: 'approve', diagnosis: diagnosis.url, red: './check',
      alternatives: '- send it back', reason: 'The red fails.', cost: 'low' })
    expect(approved).toEqual({ text: expect.stringContaining(`#7's spawned unit session sid declares ${branch} for #9: does not include requested issue #7`), isError: true })
    expect(world.runs.filter(run => run.includes(' comment '))).toEqual([])
  })

  // contract: plan and spawn read an issue whose spawned session declared another unit as unknown, a broken binding naming the session and the identity it declares, never as working, and spawn starts nothing
  test(`plan and spawn read a spawned session that declared another unit ${name} as unknown`, async ($, on) => {
    const { world, branch } = await arrangeRebound($, on, isSameBranch)
    const named = `#7's spawned unit session sid declares ${branch} for #9: does not include requested issue #7`
    const plan = (await callModTool($, 'plan')).text
    const spawned = await callModTool($, 'spawn', { number: 7 })
    expect({ plan, namesExpected: plan.includes('expected branch'), spawned, started: herdrRuns(world, 'agent start') })
      .toEqual({ plan: expect.stringContaining(`unit unknown (${named})`), namesExpected: false, spawned: { text: expect.stringContaining(named), isError: true }, started: [] })
  })

  // contract: a spawned session whose binding is broken still holds every issue it declares: another chat's declare_flow of one is refused, naming that session
  test(`another chat cannot declare an issue a spawned session that declared another unit ${name} holds`, async ($, on) => {
    const { world } = await arrangeRebound($, on, isSameBranch)
    world.chat.id = 'fresh'
    world.seedChat('fresh', createEmptySession('fresh'))
    expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [9] })).deny).toContain('#9 is declared by the unit of #7, which runs in session sid')
  })

  // contract: /flow report names a spawned session that declared another unit as an unknown step, a broken binding naming the session and the identity it declares, never as no unit
  test(`/flow report names a spawned session that declared another unit ${name} as unknown`, async ($, on) => {
    const { branch } = await arrangeRebound($, on, isSameBranch)
    const lines = ((await runFlowCommand($, 'report')).text ?? '').split('\n')
    expect({ step: lines.find(line => line.startsWith('Step')), merge: lines.find(line => line.startsWith('Merge')) }).toEqual({
      step: `Step        unknown (#7's spawned unit session sid declares ${branch} for #9: does not include requested issue #7)`, merge: 'Merge       unknown' })
  })
}

for (const [name, declared, named] of [
  ['two other issues', { flow: 'fix', issues: [9, 10] }, 'for #9, #10'],
  ['no issues', { flow: 'small-feature' }, 'for no issues'],
] as const) {
  // contract: the other-unit text names the session's complete declared identity, every issue of it or no issues, beside the requested issue it lacks, in plan and in approve_unit's refusal
  test(`a spawned session that declared a unit of ${name} is named with its whole identity in plan and approve_unit`, async ($, on) => {
    const { branch } = await arrangeRebound($, on, false, declared)
    const text = `#7's spawned unit session sid declares ${branch} ${named}: does not include requested issue #7`
    const plan = (await callModTool($, 'plan')).text
    const approved = await callModTool($, 'approve_unit', { number: 7, kind: 'approve', diagnosis: diagnosis.url, red: './check',
      alternatives: '- send it back', reason: 'The red fails.', cost: 'low' })
    expect({ plan, approved }).toEqual({ plan: expect.stringContaining(`unit unknown (${text})`), approved: { text: expect.stringContaining(text), isError: true } })
  })
}

for (const [name, declares, named] of [
  ['its issue on another branch', { branch: 'b', issues: [21] }, 'declares b for #21: branch b differs from expected branch a'],
  ['another issue on another branch', { branch: 'b', issues: [22] }, 'declares b for #22: does not include requested issue #21, and branch b differs from expected branch a'],
] as const) {
  // contract: merge_child names the expected branch its own read established only when the session's branch differs from it, beside the missing issue when that fails too, and merges nothing
  test(`merge_child refuses a child issue whose spawned session declares ${name}, naming only what differs`, async ($, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinatorSession, ...gateOptions, parents: { 2: 1, 21: 2 } })
    await world.ready
    await seedUnit(world, 'child', { branch: 'a', issues: [2, 21] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
    await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: coveredSkips() })
    await seedUnit(world, 'other', { branch: declares.branch, issues: [...declares.issues] }, { skips: coveredSkips() })
    markSpawned(world, [21], 'other')
    markSpawned(world, [1], 'parent')
    world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
    for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
    const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect({ outcome, par: live.graph?.refs.par, gate: readGateFile(world) })
      .toEqual({ outcome: { text: expect.stringContaining(`#21's spawned unit session other ${named}`), isError: true }, par: 'p1', gate: undefined })
  })
}
