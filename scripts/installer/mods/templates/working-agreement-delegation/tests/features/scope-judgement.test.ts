import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { arrange as arrangeUnit, coordinator as coordinatorId, decisionFields, unitBox } from '../support/delegated-step'
import { callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { become, readBox } from '../support/mail'
import { seedUnit } from '../support/parallel-worktrees'
import { arrangeFinishedBeside, createSpawnWorld, herdrRuns } from '../support/spawn'
import { buildScope, coordinatorHost, createWorld, records, root, scopeFile, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

/** A unit tool as the table calls it: its arguments beside the number, the tail and the user's command its refusals name, and the words and error flag of its next check's reply past the scope when no unit exists. */
interface ToolCase { tool: string; args: Record<string, unknown>; action: string; command: string; next: { fragments: string[]; isError: boolean } }

/** How the coordinator's scope and the issue's native parent stand for one cell of the table. */
type Cell = 'in scope' | 'unreadable scope' | 'no scope' | 'covered' | 'unrelated' | 'parent unreadable'

/** What a call leaves behind, so a refusal can be shown to have changed nothing. */
interface Trace { files: Map<string, string>; herdr: number; writes: string[]; branches: string[] }

/** The decision fields every decision-posting tool takes. */
const decision = { alternatives: 'a', reason: 'r', cost: 'low' }
/** Each unit tool the scope judges, as the table calls it. */
const tools: ToolCase[] = [
  { tool: 'spawn', args: {}, action: 'starting its unit', command: ': /flow delegate 3', next: { fragments: ['#3', 'is not triaged'], isError: true } },
  { tool: 'approve_unit', args: { kind: 'approve', diagnosis: 'https://github.com/o/r/issues/3#issuecomment-1', red: 'x', ...decision }, action: 'its approval', command: ': /flow approve',
    next: { fragments: ['#3', 'has no spawned unit'], isError: true } },
  { tool: 'skip_unit', args: { step: 'diagnose', ...decision }, action: '/flow skip diagnose there', command: ': /flow skip',
    next: { fragments: ['#3', 'has no unit spawn started'], isError: true } },
  { tool: 'follow_up_unit', args: { issue: 3, ...decision }, action: '/flow follow-up #3 there', command: ': /flow follow-up',
    next: { fragments: ['#3', 'has no unit spawn started'], isError: true } },
  { tool: 'retire_unit', args: { reason: 'r', cost: 'low' }, action: 'retiring its unit', command: ': /flow retire 3', next: { fragments: ['#3', 'has no unit branch'], isError: true } },
  { tool: 'escalate_unit', args: { reason: 'r' }, action: 'escalating its unit', command: '', next: { fragments: ['#3', 'has no unit spawn started'], isError: true } },
  { tool: 'unit_prompt', args: { text: 'hello' }, action: 'messaging its unit', command: '', next: { fragments: ['#3', 'no mailbox'], isError: true } },
  { tool: 'unit_read', args: {}, action: 'reading its unit', command: '', next: { fragments: ['#3', 'holds no session'], isError: true } },
]
/** Every way the scope and the issue's parent can stand. */
const cells: Cell[] = ['in scope', 'unreadable scope', 'no scope', 'covered', 'unrelated', 'parent unreadable']
/** Fragments of the scope's refusals, which a call the scope lets through never names. */
const scopeRefusals = ['is not in this coordinator', 'delegates nothing', 'is not delegated itself', 'cannot tell whether', 'delegation scope']
/** The caller's own layer host record, which the first layer hook of a load stamps: the layer's housekeeping, no record of a refused call. */
const ownHost = `${records}/dhost/sid.json`
/** The follow_up_unit case of the table. */
const followUp = tools.find(each => each.tool === 'follow_up_unit')!
/**
 * Tells whether gh arguments hold a native-parent query.
 * @param args - The gh arguments.
 * @returns Whether they query an issue's parent.
 */
const isParentQuery = (args: string[]): boolean => args.some(arg => /:issue\(number:\d+\)\{number parent\{/.test(arg))
/**
 * Counts the native-parent queries the world's commands ran.
 * @param world - The world.
 * @returns How many parent queries ran.
 */
const countParentReads = (world: World): number => world.runs.filter(run => /i\d+:issue\(number:\d+\)\{number parent\{/.test(run)).length

/**
 * Builds a coordinator world inside herdr whose scope and parents stand as the cell says; the parent query fails where no parent may be read.
 * @param on - The test's hook registration.
 * @param cell - The cell.
 * @param issues - The scope's issues when it holds none of the addressed ones.
 * @param parents - The native parents GitHub answers.
 * @param options - Options replacing the defaults.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], cell: Cell, issues = [1], parents: Record<number, number> = { 3: 1 }, options: Options = {}): World {
  const isParentFailed = cell === 'in scope' || cell === 'parent unreadable'
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, parents: cell === 'covered' ? parents : {},
    gh: args => isParentFailed && isParentQuery(args) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined, ...options })
  if (cell === 'in scope') world.files.set(scopeFile('sid'), buildScope('sid', [3]))
  else if (cell === 'unreadable scope') world.files.set(scopeFile('sid'), '{')
  else if (cell !== 'no scope') world.files.set(scopeFile('sid'), buildScope('sid', issues))
  return world
}

/**
 * Takes what a world holds now: its files but the caller's own layer host record, which the first layer hook of a load stamps, its herdr calls, its GitHub writes and
 * its local branches with their tips, read through git.
 * @param world - The world.
 * @returns The trace.
 */
async function trace(world: World): Promise<Trace> {
  const refs = await world.boundaries.processes.run(['git', '-C', root, 'for-each-ref', '--format=%(refname) %(objectname)'], { timeoutMs: 5000 })
  expect(refs.exitCode).toBe(0)
  return { files: new Map([...world.files].filter(([path]) => path !== ownHost)), herdr: world.herdrCalls.length, branches: refs.stdout.split('\n').filter(line => line.startsWith('refs/heads/')),
    writes: world.runs.filter(run => /\bcomment\b|--method (POST|PATCH|DELETE)|-X (POST|PATCH|DELETE)|issue edit/.test(run)) }
}

/**
 * Words the refusal each cell expects, naming the issue with its role.
 * @param cell - The cell.
 * @param tool - The tool.
 * @param subject - The issue as the text names it, its number alone or after the role its refusal names it by.
 * @param issue - The issue number.
 * @param scope - The scope's issues as describeScope words them.
 * @returns The text, or none for a cell that proceeds.
 */
function expected(cell: Cell, tool: ToolCase, subject: string, issue: number, scope = '#1'): string | null {
  switch (cell) {
    case 'in scope': case 'covered': return null
    case 'unreadable scope': return `the delegation scope ${scopeFile('sid')} is unreadable: not JSON`
    case 'no scope': return `this coordinator delegates nothing; ${tool.action} is the user's`
    case 'unrelated': return `${subject} is not in this coordinator's scope (${scope}); ${tool.action} is the user's${tool.command}`
    case 'parent unreadable': return `cannot tell whether ${subject} is covered through an ancestor: the ancestor chain of #${issue} on GitHub is unreadable: `
  }
}

for (const tool of tools) {
  for (const cell of cells) {
    // contract: each issue-addressed unit tool judges its issue against the own scope first, in one of six cases: an issue the scope holds reads no ancestor, one under a scope issue is covered through its ancestor chain, and a refusal names only what was read, and changes nothing
    test(`${tool.tool} on an issue whose scope stands ${cell} ${cell === 'in scope' ? 'proceeds past the scope, reading no parent' : cell === 'covered' ? 'proceeds past the scope through its ancestor' : 'refuses with that case\'s text and changes nothing'}`, async ($, on) => {
      const world = arrange(on, cell)
      await world.ready
      const before = await trace(world)
      const reply = await callModTool($, tool.tool, { number: 3, ...tool.args })
      const text = expected(cell, tool, '#3', 3)
      expect(reply.text).not.toContain('did not finish')
      if (text === null) {
        expect(reply.isError).toBe(tool.next.isError)
        for (const fragment of tool.next.fragments) expect(reply.text).toContain(fragment)
        for (const refusal of scopeRefusals) expect(reply.text).not.toContain(refusal)
        expect(countParentReads(world)).toBe(cell === 'covered' ? 1 : 0)
        return
      }
      expect(reply).toEqual({ text: expect.stringContaining(text), isError: true })
      if (cell === 'unreadable scope' || cell === 'parent unreadable') expect(reply.text).toContain('nothing was changed')
      if (cell === 'parent unreadable') {
        expect(reply.text).toContain('gh issue view 3')
        expect(reply.text).not.toContain('sub-issue of')
        expect(reply.text).not.toContain('not in this coordinator\'s scope')
      }
      if (cell === 'unrelated') {
        expect(reply.text).not.toContain('sub-issue of')
        expect(reply.text).not.toContain('act on #')
      }
      expect([...world.files.keys()].filter(path => !before.files.has(path))).toEqual([ownHost])
      expect(await trace(world)).toEqual(before)
    })
  }
}

// contract: an absent scope file refuses every issue-addressed unit tool once, before any issue is judged, as a scope that delegates nothing
test('an absent scope is answered before the issue, so no parent is read', async ($, on) => {
  const world = arrange(on, 'no scope', [1], {}, { gh: args => isParentQuery(args) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
  await world.ready
  for (const tool of tools) expect((await callModTool($, tool.tool, { number: 3, ...tool.args })).text).toContain('this coordinator delegates nothing')
  expect(countParentReads(world)).toBe(0)
})

for (const cell of ['unrelated', 'parent unreadable'] as const) {
  // contract: follow_up_unit judges its target issue against the scope; a refusal names the follow-up's issue, posts no decision and sends no step
  test(`follow_up_unit on a target issue that stands ${cell} refuses naming the follow-up's issue`, async ($, on) => {
    const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, parents: {},
      gh: args => cell === 'parent unreadable' && isParentQuery(args) ? { exitCode: 1, stderr: 'HTTP 502' } : undefined })
    world.files.set(scopeFile('sid'), buildScope('sid', [3]))
    await world.ready
    const before = await trace(world)
    const reply = await callModTool($, 'follow_up_unit', { ...followUp.args, number: 3, issue: 5 })
    const text = expected(cell, { ...followUp, action: '/flow follow-up #5 there' }, 'the follow-up\'s issue #5', 5, '#3')!
    expect(reply).toEqual({ text: expect.stringContaining(text), isError: true })
    expect(await trace(world)).toEqual(before)
  })
}

// contract: follow_up_unit on a usable unit whose target issue is in the scope itself posts the follow-up's decision and sends its step
test('follow_up_unit on a directly scoped target posts the decision and sends the step to the unit', async ($, on) => {
  const { world, github } = await arrangeUnit(on, 'none')
  world.files.set(scopeFile(coordinatorId), buildScope(coordinatorId, [3, 5]))
  become(world, coordinatorId)
  const reply = await callModTool($, 'follow_up_unit', { number: 3, issue: 5, ...decisionFields, reason: 'The PR is open.' })
  expect(reply).toEqual({ text: expect.any(String), isError: false })
  expect(github.comments.filter(comment => comment.body.startsWith('## Delegated decision') && comment.body.includes('/flow follow-up #5'))).toHaveLength(1)
  expect(readBox(world, unitBox, 'new').filter(mail => mail.kind === 'step')).toHaveLength(1)
})

// contract: follow_up_unit judges its unit and its target from one read of the own scope, so a second read is never needed to refuse the target
test('follow_up_unit on a scoped unit and an unrelated target reads the scope once and one parent, and refuses the target', async ($, on) => {
  const reads = { isArmed: false, count: 0 }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, parents: {},
    failRead: path => path === scopeFile('sid') && reads.isArmed && ++reads.count > 1 })
  world.files.set(scopeFile('sid'), buildScope('sid', [3]))
  await world.ready
  const before = await trace(world)
  reads.isArmed = true
  const reply = await callModTool($, 'follow_up_unit', { ...decision, number: 3, issue: 5 })
  reads.isArmed = false
  expect(reply).toEqual({ text: expect.stringContaining('the follow-up\'s issue #5 is not in this coordinator\'s scope (#3); /flow follow-up #5 there is the user\'s: /flow follow-up'), isError: true })
  expect(reads.count).toBe(1)
  expect(countParentReads(world)).toBe(1)
  expect(await trace(world)).toEqual(before)
})

// contract: the scope is judged before the unit-host check, so an out-of-scope call outside a unit host gets the scope refusal, never the unit-host one
test('an out-of-scope call outside a unit host is refused for its scope, not for the unit host', async ($, on) => {
  const world = arrange(on, 'unrelated', [1], {}, { herdrEnv: {} })
  await world.ready
  for (const tool of tools) {
    const reply = await callModTool($, tool.tool, { number: 3, ...tool.args })
    expect(reply, tool.tool).toEqual({ text: expect.stringContaining(expected('unrelated', tool, '#3', 3)!), isError: true })
    expect(reply.text, tool.tool).not.toContain('runs in no unit host')
  }
})

// contract: the follow-up's target is judged before the cap, so an unrelated target is refused for its scope, never for a full cap
test('follow_up_unit on an unrelated target refuses for the scope before the cap judges the finished unit', async ($, on) => {
  const world = await arrangeFinishedBeside(on, [1, 2, 3, 4], { parents: {} })
  world.files.set(scopeFile('sid'), buildScope('sid', [7]))
  const before = await trace(world)
  const reply = await callModTool($, 'follow_up_unit', { ...decision, number: 7, issue: 99 })
  expect(reply).toEqual({ text: expect.stringContaining('the follow-up\'s issue #99 is not in this coordinator\'s scope (#7)'), isError: true })
  expect(reply.text).not.toContain('holds no slot')
  expect((await trace(world)).writes).toEqual(before.writes)
  expect([...world.files.keys()].filter(path => path.includes('/mail/') && !before.files.has(path))).toEqual([])
})

for (const [name, args] of [
  ['follow_up_unit', { ...decision, issue: 7 }],
  ['unit_prompt', { text: 'Run merge_parent.', kind: 'assign' }],
] as const) {
  // contract: an out-of-scope issue is refused for its scope before the cap is judged, never with the cap's refusal
  test(`${name} on an out-of-scope finished unit at the cap gets the scope refusal, not the cap's`, async ($, on) => {
    const world = await arrangeFinishedBeside(on, [1, 2, 3, 4], { parents: {} })
    world.files.set(scopeFile('sid'), buildScope('sid', [12]))
    const reply = await callModTool($, name, { number: 7, ...args })
    expect(reply).toEqual({ text: expect.stringContaining('#7 is not in this coordinator\'s scope (#12)'), isError: true })
    expect(reply.text).not.toContain('holds no slot')
  })
}

// contract: a parent is read fresh from GitHub, never taken from the session record, so a recorded parent in the scope never covers an issue GitHub says is unrelated
test('a recorded parent in the scope does not cover an issue whose fresh parent is none', async ($, on) => {
  const world = arrange(on, 'unrelated', [1], {}, { session: { ...coordinator, info: { 3: { title: 't', labels: [], parent: 1 } } } })
  await world.ready
  const reply = await callModTool($, 'unit_read', { number: 3 })
  expect(reply.text).toContain('#3 is not in this coordinator\'s scope (#1)')
  expect(countParentReads(world)).toBe(1)
})

// contract: a recorded parent never stands in for a fresh read that failed: the reply is the parent-unreadable text, never coverage
test('a recorded parent in the scope with a failed fresh read is unreadable, never coverage', async ($, on) => {
  const world = arrange(on, 'parent unreadable', [1], {}, { session: { ...coordinator, info: { 3: { title: 't', labels: [], parent: 1 } } } })
  await world.ready
  const reply = await callModTool($, 'unit_read', { number: 3 })
  expect(reply.text).toContain('cannot tell whether #3 is covered through an ancestor')
  expect(reply.text).not.toContain('sub-issue of')
})

for (const [name, release] of [
  ['its process ends', async (world: World) => { seedHostRecord(world, 'manual', JSON.stringify({ ...coordinatorHost, pid: 404 })) }],
  ['it declares a flow without the issue', async (world: World) => { await seedUnit(world, 'manual', { branch: 'main', issues: [13] }, {}) }],
] as const) {
  // contract: spawn and plan name the step that releases an issue another running session declares, never /flow retire, and drop it once that session releases it
  test(`spawn and plan name how a declaring session releases the issue, and start it once ${name}`, async ($, on) => {
    const world = createSpawnWorld(on, [], { 12: {} })
    await world.ready
    world.files.set(scopeFile('sid'), buildScope('sid', [12]))
    // why: a declaration on the default branch holds nothing, and a branch with no ref releases its own hold, so only the running session keeps the issue.
    await seedUnit(world, 'manual', { branch: 'manual-work', issues: [12] }, {})
    seedHostRecord(world, 'manual', JSON.stringify(coordinatorHost))
    const step = 'until session manual ends or declares a flow without #12'
    const spawned = await callModTool($, 'spawn', { number: 12 })
    expect(spawned).toEqual({ text: expect.stringContaining(step), isError: true })
    expect(spawned.text).not.toContain('/flow retire')
    const plan = (await callModTool($, 'plan')).text
    expect(plan).toContain(step)
    expect(plan).not.toContain('/flow retire')
    expect(herdrRuns(world, 'worktree create')).toEqual([])
    await release(world)
    expect((await callModTool($, 'plan')).text).not.toContain(step)
    expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  })
}

// contract: the registered descriptions of the unit tools that read or message a unit say they act only within the scope, and follow_up_unit's that its target must be in it
test('unit_read, unit_prompt and follow_up_unit describe the scope they act within', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  for (const tool of ['unit_read', 'unit_prompt']) {
    const description = world.toolDescriptions.get(tool) ?? ''
    expect(description, tool).toMatch(/\bonly (on|for|within)\b[^.]*\bdelegation scope\b/i)
    expect(description, tool).toMatch(/\brefus\w*\b[^.]*\b(any|every) other\b/i)
    expect(description, tool).toMatch(/\b(naming|names|saying|says|explaining|explains|with) (why|the reason|its reason)\b/i)
  }
  expect(world.toolDescriptions.get('follow_up_unit')).toMatch(/\btarget\b[^.]*\b(must be|is required to be|has to be)\b[^.]*\bin this coordinator's (delegation )?scope\b/i)
})
