import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { createEmptyUnit, parseObservedEnd, parseSession, parseUnitRecord, retainRuns } from '../../hooks/domain/records'
import { conformanceGraph } from '../support/graph-fixture'
import { buildParentGraph, buildPullRequest, buildSavedSession, buildVerifyRun, diagnosed, diagnoseRuns, diagnosisComment, noFlow, verifyFile } from '../support/builders'
import { declareFlow, endTurn, readCurrentStep, readFlowStatus, readStepStates } from '../support/helpers'
import { common, createGate, createTestPort, createWorld, records, root } from '../support/world'
import { initializeSession, updateSession } from '../../hooks/core/session-records'
import { readCommonDir } from '../../hooks/core/record-paths'
import { pruneRecords } from '../../hooks/core/pruning'
import { temporaryExpiryMs } from '../../hooks/core/timing'
import type { Options } from '../support/world'

// why: gh's own words when the TCP dial to api.github.com times out, a failure retried and then reported as unreachable.
const dialTimeout = { exitCode: 1, stderr: 'Post "https://api.github.com/graphql": dial tcp 140.82.121.6:443: i/o timeout' }
// why: gh's own words for a permission GitHub refuses, a failure no retry changes.
const forbidden = { exitCode: 1, stderr: 'HTTP 403: Resource not accessible by integration' }

/** git's own words when HEAD is corrupt, which it shares with a directory no repository owns. */
const corruptHead = { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' }

/** A turn's unchecked fact as the turn-end check writes it: one detailed reason and its count. */
const turnUnchecked = { kind: 'unchecked', fact: { toolUseId: 'turn t1', reasons: ['trees read failed after: index locked'] },
  factId: 'a'.repeat(40), toolUseIds: ['turn t1'], start: 1, end: 2, sessionId: 'sid', count: 1 }
/** A turn's default-tree fact as the turn-end check writes it. */
const turnDefaultTree = { kind: 'default-tree', fact: { root: '/repo', before: 't1', after: 't2' },
  factId: 'b'.repeat(40), toolUseIds: ['turn t1'], start: 1, end: 2, sessionId: 'sid' }
/** A pull request's protected fields, as a removed PR snapshot or PR fact held them. */
const prFields = { state: 'OPEN', closedAt: null, autoMergeRequest: null, isInMergeQueue: false, reviews: { totalCount: 0 } }

/**
 * Tells an issue read apart from the other GraphQL reads that name an issue.
 * @param args - The gh arguments.
 * @returns Whether the call reads the issue itself.
 */
function isIssueRead(args: string[]): boolean {
  return args.join(' ').includes('issue(number:') && !args.join(' ').includes('closedByPullRequestsReferences')
}

/**
 * Tells a SHA comparison apart from the other gh calls.
 * @param args - The gh arguments.
 * @returns Whether the call compares two SHAs.
 */
function isComparison(args: string[]): boolean {
  return args.join(' ').startsWith('api --include repos/{owner}/{repo}/compare/')
}

function recordPaths(files: Map<string, string>, kind: string): string[] {
  return [...files.keys()].filter(path => path.startsWith(`${records}/${kind}/`) && path.endsWith('.json'))
}

test('declaration writes canonical identities and complete records in the common dir without temporary files', async ($, on) => {
  const { files, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow })
  expect((await declareFlow($, 'small-feature', [3, 1, 3])).deny).toBeUndefined()
  const identity = { branch: 'feature', issues: [1, 3] }
  const paths = recordPaths(files, 'u')
  expect(paths).toHaveLength(1)
  expect(JSON.parse(files.get(paths[0]!)!)).toEqual({ v: 1, identity, flow: 'small-feature', generation: sessions.get('sid')?.units[0]?.generation })
  expect(JSON.parse(files.get(`${records}/s/sid.json`)!)).toEqual(sessions.get('sid'))
  expect(sessions.get('sid')?.unit).toEqual(identity)
  expect([...files.keys()].some(path => path.includes('/.tmp-'))).toBe(false)
})

test('the exact identity continues across chats, inherits evidence, and a different issue set creates another unit', async ($, on) => {
  const checkout = { branch: 'feature', isDirty: true, tree: 'tree', ahead: 0 }
  const { chat, files, sessions } = createWorld(on, checkout, { approvedConfig: verifyFile, verifyFile, unit: { skills: ['grilling', 'to-spec'], verifyRuns: [buildVerifyRun({ tree: 'tree' })], approval: 'd' } })
  await declareFlow($, 'small-feature', [1])
  chat.id = 'second'
  await declareFlow($, 'close-out', [1])
  expect(recordPaths(files, 'u')).toHaveLength(1)
  expect(recordPaths(files, 's')).toHaveLength(2)
  expect(await readCurrentStep($)).toBe('Commit')
  const continued = sessions.get('second')?.units[0]
  expect(continued?.skills).toEqual(['grilling', 'to-spec'])
  expect(continued?.approval).toBe('d')
  checkout.ahead = 1
  await declareFlow($, 'small-feature', [2])
  expect(recordPaths(files, 'u')).toHaveLength(2)
  expect(sessions.get('second')?.units).toHaveLength(2)
  expect(sessions.get('second')?.unit?.issues).toEqual([2])
  expect(await readFlowStatus($)).toContain('Small feature')
})

for (const malformed of ['{"v":2}', '{"v":1,"identity":{"branch":"feature","issues":[]},"flow":7}']) {
  test(`a shared declaration that is JSON but no valid record is absent: ${JSON.stringify(malformed)}`, async ($, on) => {
    const { files } = createWorld(on, { branch: 'feature' }, { session: noFlow })
    await declareFlow($, 'small-feature')
    files.set(recordPaths(files, 'u')[0]!, malformed)
    expect(await readFlowStatus($)).toContain('No flow declared')
    expect(files.get(recordPaths(files, 'u')[0]!)).toBe(malformed)
  })
}

for (const [name, text] of [['not JSON', '{'], ['no valid record', '{"sessionId":"sid"}']] as const) {
  test(`another session's mirror that is ${name} refuses continuing that chat, naming the file and never suggesting its removal`, async ($, on) => {
    const { chat, files, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow })
    await declareFlow($, 'small-feature', [1])
    const path = `${records}/s/sid.json`
    files.set(path, text)
    chat.id = 'second'
    const refusal = (await declareFlow($, 'small-feature', [1])).deny ?? ''
    expect(refusal).toContain(`the session mirror ${path} is unreadable`)
    expect(refusal).toContain(`check \`jq . ${path}\``)
    expect(refusal).not.toMatch(/delete|remove/i)
    expect(sessions.get('second')?.units ?? []).toEqual([])
    expect(files.get(path)).toBe(text)
  })
}

test('strict parsers reject a malformed field anywhere without filling defaults', () => {
  const session = buildSavedSession()
  expect(parseSession(session)).toEqual(session)
  for (const broken of [{ v: 2 }, { isLong: undefined }, { gh: 'bad' }, { info: [] },
    { unit: { branch: 'feat', issues: [2, 1] } }, { units: [{ identity: { branch: 'feat', issues: [] }, skills: [], verify: 3 }] },
    { handoff: { state: 'failed' } }, { blocked: { edits: '1' } }, { claim: { key: 'k', document: '/d', isAutomatic: 'yes' } },
    { claim: { key: 'k', document: '/d', isAutomatic: true, host: { pid: 'x' } } }, { carried: 3 }, { carried: '' }]) expect(parseSession({ ...session, ...broken })).toBeNull()
  expect(parseUnitRecord({ v: 1, identity: { branch: 'feat', issues: [1, 1] }, flow: 'fix' })).toBeNull()
  for (const flow of ['follow-up-open', 'follow-up-merged']) expect(parseUnitRecord({ v: 1, identity: { branch: 'feat', issues: [1] }, flow })).toBeNull()
})

test('an observed end record parses only with exactly its keys', () => {
  const record = { v: 1, identity: { branch: 'a', issues: [2] }, generation: 'sid:1:1', end: 'a2' }
  expect(parseObservedEnd(record)).toEqual(record)
  for (const broken of [{ v: 2 }, { at: 1 }, { generation: undefined }, { end: '' }, { identity: { branch: 'a', issues: [2, 2] } }]) {
    expect(parseObservedEnd({ ...record, ...broken })).toBeNull()
  }
})

test('strict unit entries validate bases and whole-step skips without changing the record version', () => {
  const session = buildSavedSession()
  const entry = { identity: { branch: 'feat', issues: [1] }, skills: [], verifyRuns: [], runs: [], base: 'f1', skips: [{ step: 'code', reason: 'reviewed' }] }
  expect(parseSession({ ...session, units: [entry] })?.units[0]).toEqual(entry)
  for (const broken of [{ base: 1 }, { base: '' }, { skips: 'code' }, { skips: [{ step: 'code' }] },
    { skips: [{ step: 'code', reason: ' ' }] }, { skips: [{ step: '', reason: 'reviewed' }] },
    { skips: [{ step: 'code', reason: 'reviewed', extra: true }] }]) {
    expect(parseSession({ ...session, units: [{ ...entry, ...broken }] })).toBeNull()
  }
})

test('a skip on a step id of the other delivery step parses, so a unit that becomes or stops being a child needs no migration', () => {
  const session = buildSavedSession()
  const entry = { identity: { branch: 'a', issues: [1] }, skills: [], verifyRuns: [], runs: [], base: 'p1', baseBranch: 'main',
    skips: [{ step: 'integrate', reason: 'was a child' }, { step: 'pr', reason: 'not a child yet' }] }
  expect(parseSession({ ...session, units: [entry] })?.units[0]).toEqual(entry)
})

test('detached HEAD refuses a declaration', async ($, on) => {
  createWorld(on, { branch: 'HEAD' }, { session: noFlow })
  expect((await declareFlow($, 'small-feature')).deny).toContain('check out a branch first')
})

test('unreadable GitHub refuses non-default declarations even without issues', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, failing: 'gh' })
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain('Cannot read GitHub: ')
  expect((await declareFlow($, 'small-feature')).deny).toContain('Cannot read GitHub: ')
})

test('a logged-out probe refuses a declaration by its real cause, without a retry', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, isLoggedOut: true })
  const deny = (await declareFlow($, 'small-feature', [1])).deny
  expect(deny).toContain('Cannot read GitHub: not authenticated — run gh auth login')
  expect(deny).not.toContain('declare again')
  expect(deny).not.toContain('unreachable')
})

test('a probe failing after a remembered issue-read failure refuses a declaration by the probe\'s own cause', async ($, on) => {
  const limited = { exitCode: 1, stdout: 'retry-after: 60\n', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }
  const options: Options = { session: noFlow, gh: args => args.join(' ').includes('/comments') ? limited : undefined }
  const { clock } = createWorld(on, { branch: 'feature' }, options)
  expect((await declareFlow($, 'fix', [1])).deny).toBeUndefined()
  options.isLoggedOut = true
  await clock.advance(61000)
  const deny = (await declareFlow($, 'fix', [1])).deny
  expect(deny).toContain('Cannot read GitHub: not authenticated — run gh auth login')
  expect(deny).not.toContain('rate limited')
})

test('a probe that cannot connect refuses a declaration with its error and offers another declaration', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, gh: args => args.join(' ').startsWith('api user') ? dialTimeout : undefined })
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain(`Cannot read GitHub: GitHub unreachable after 3 attempts: ${dialTimeout.stderr} — declare again.`)
})

test('a permanent failure of the pull request read refuses a declaration with its error, without a retry', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, gh: args => args.join(' ').includes('head=feature') ? forbidden : undefined })
  const deny = (await declareFlow($, 'small-feature', [1])).deny
  expect(deny).toContain(`Cannot read the branch's pull requests: ${forbidden.stderr}`)
  expect(deny).not.toContain('declare again')
})

test('a rate-limited issue read refuses a declaration with its wait, without a retry', async ($, on) => {
  const limited = { exitCode: 1, stdout: 'retry-after: 60\n', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }
  createWorld(on, { branch: 'feature' }, { session: noFlow, gh: args => isIssueRead(args) ? limited : undefined })
  const deny = (await declareFlow($, 'small-feature', [3])).deny
  expect(deny).toContain('Cannot read issue #3: rate limited, retry after 60 s')
  expect(deny).not.toContain('declare again')
  expect(deny).not.toContain('unreachable')
})

test('an issue read that cannot connect refuses a declaration with its error and offers another declaration', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, gh: args => isIssueRead(args) ? dialTimeout : undefined })
  expect((await declareFlow($, 'small-feature', [3])).deny).toContain(`Cannot read issue #3: GitHub unreachable after 3 attempts: ${dialTimeout.stderr} — declare again.`)
})

test('a missing issue still refuses a declaration with a check of its number', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, missing: [3] })
  const deny = (await declareFlow($, 'small-feature', [3])).deny
  expect(deny).toContain('Issue #3: not found — check the number.')
  expect(deny).not.toContain('Cannot read')
})

test("a comparison that cannot connect while reading the previous unit's conclusion refuses a declaration and offers another", async ($, on) => {
  createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, { session: { issues: [] }, unit: { base: 'm1' },
    prs: [buildPullRequest({ state: 'MERGED', headRefOid: 'f1', headRefName: 'feat' })], gh: args => isComparison(args) ? dialTimeout : undefined })
  expect((await declareFlow($, 'small-feature', [1])).deny).toContain(`Cannot read the previous unit's conclusion: GitHub unreachable after 3 attempts: ${dialTimeout.stderr} — declare again.`)
})

test("a permanent comparison failure while reading the unit's conclusion refuses a declaration with its error, without a retry", async ($, on) => {
  createWorld(on, { branch: 'feat', graph: structuredClone(conformanceGraph) }, { unit: { base: 'm1' },
    prs: [buildPullRequest({ state: 'MERGED', headRefOid: 'f1', headRefName: 'feat' })], gh: args => isComparison(args) ? forbidden : undefined })
  const deny = (await declareFlow($, 'small-feature', [1])).deny
  expect(deny).toContain(`Cannot read the unit's conclusion: ${forbidden.stderr}`)
  expect(deny).not.toContain('declare again')
  expect(deny).not.toContain('unreachable')
})

test('startup repairs a deleted mirror on the 60 second tick', async ($, on) => {
  const { files, clock, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await declareFlow($, 'small-feature')
  files.delete(`${records}/s/sid.json`)
  await clock.advance(59999)
  expect(files.has(`${records}/s/sid.json`)).toBe(false)
  await clock.advance(1)
  const mirror = files.get(`${records}/s/sid.json`)
  expect(mirror).toBeDefined()
  expect(JSON.parse(mirror!)).toEqual(sessions.get('sid'))
})

test('startup seeds an undefined state only from a valid same-session mirror', async ($, on) => {
  const { files, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow, isStateAbsent: true })
  const saved = buildSavedSession()
  files.set(`${records}/s/sid.json`, JSON.stringify({ ...saved, blocked: { edits: 4 } }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect(sessions.get('sid')?.blocked.edits).toBe(4)
})

test('HEAD file changes refresh the declared branch and GitHub, while index changes do nothing', async ($, on) => {
  const checkout = { branch: 'feature', ahead: 0 }
  const world = createWorld(on, checkout, { session: noFlow })
  const { clock, runs } = world
  await declareFlow($, 'small-feature')
  const before = runs.length
  checkout.ahead = 1
  await $.classic.FileChanged({ file_path: `${common}/index`, event: 'change' })
  await clock.settle()
  expect(runs.slice(before).filter(command => command.includes('status --porcelain=v2'))).toHaveLength(0)
  await $.classic.FileChanged({ file_path: `${common}/HEAD`, event: 'change' })
  await clock.settle()
  expect((await readStepStates(world)).Code).toBe('done')
  expect(runs.slice(before).some(command => command.startsWith('gh '))).toBe(true)
})

test('overlapping signals coalesce into one queued read and a full signal upgrades a local one', async ($, on) => {
  const gate = createGate()
  const options: Options = { session: noFlow }
  const checkout = { branch: 'feature', ahead: 0 }
  const world = createWorld(on, checkout, options)
  const { clock, runs } = world
  await declareFlow($, 'small-feature')
  await clock.advance(61000)
  options.statusGate = gate.promise
  const before = runs.length
  checkout.ahead = 1
  const first = $.classic.FileChanged({ file_path: `${common}/HEAD`, event: 'change' })
  await clock.settle()
  const second = $.classic.FileChanged({ file_path: `${common}/refs/heads/feature`, event: 'change' })
  const third = endTurn($)
  await clock.settle()
  expect(runs.slice(before).some(command => command.includes('status --porcelain=v2'))).toBe(true)
  gate.open()
  await Promise.all([first, second, third])
  expect((await readStepStates(world)).Commit).toBe('done')
  expect(runs.slice(before).some(command => command.startsWith('gh '))).toBe(true)
})

test('the pane retains the chat unit and names its branch while another branch is checked out', async ($, on) => {
  const checkout = { branch: 'feat', graph: conformanceGraph }
  const { clock, views } = createWorld(on, checkout, { session: noFlow })
  await declareFlow($, 'small-feature', [1])
  checkout.branch = 'other'
  await $.classic.FileChanged({ file_path: `${common}/worktrees/another/HEAD`, event: 'change' })
  await clock.settle()
  const view = views.at(-1)
  expect(view?.flow).toBe('Small feature')
  expect(view?.issues.map(issue => issue.number)).toEqual([1])
  expect(view?.meta.find(row => row.key === 'Branch')?.value).toBe('feat')
})

test('evidence prefers this chat then other session filenames, with a union of skills', async ($, on) => {
  const { files, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow,
    unit: { skills: ['own'] } })
  const base = sessions.get('sid')!
  const identity = { branch: 'feature', issues: [1] }
  for (const name of ['b', 'a']) files.set(`${records}/s/${name}.json`, JSON.stringify({ ...base, sessionId: name,
    unit: identity, units: [{ identity, skills: [name], verifyRuns: [], runs: [], approval: name }],
  }))
  await declareFlow($, 'small-feature', [1])
  const entry = sessions.get('sid')?.units[0]
  expect(entry?.skills).toEqual(['own', 'a', 'b'])
  expect(entry?.verifyRuns).toEqual([])
  expect(entry?.approval).toBe('a')
})

// contract: declaring in an inert session, outside every repository with no unit, answers inactive and declares nothing
test('declaring outside a repository answers inactive and declares nothing', async ($, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow, isOutsideRepo: true })
  const answer = await declareFlow($, 'small-feature')
  expect(answer.deny ?? String(answer.result ?? '')).toContain('inactive: not in a git repository')
  expect(world.sessions.get('sid')?.unit).toBeNull()
})

for (const [name, text, defect] of [
  ['that is not JSON', '{', 'not JSON'],
  ['that is JSON but no valid record', '{"v":2}', 'it holds no valid session record'],
  ['that names another session', JSON.stringify({ ...buildSavedSession(), sessionId: 'other' }), 'it names session other, not sid'],
] as const) {
  test(`the seed from a mirror ${name} throws naming the file and writes nothing`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feature' }, { session: noFlow, isStateAbsent: true })
    const path = `${records}/s/sid.json`
    world.files.set(path, text)
    await expect(initializeSession(createTestPort(world))).rejects.toThrow(`the session mirror ${path} is unreadable`)
    await expect(initializeSession(createTestPort(world))).rejects.toThrow(defect)
    expect(world.peekSessionState().value).toBeUndefined()
    expect(world.files.get(path)).toBe(text)
  })
}

/**
 * Builds a session mirror holding the given violations and extra session keys.
 * @param violations - The violations the session holds.
 * @param extra - Further session keys.
 * @returns The mirror's text.
 */
function mirrorWith(violations: object[], extra: object = {}): string {
  return JSON.stringify({ ...buildSavedSession(), violations, ...extra })
}

for (const [name, text] of [
  ...['refs read failed before', 'refs read failed after', 'trees read failed before', 'trees read failed after', 'PR read failed before', 'PR read failed after',
    'repository read failed before', 'repository read failed after', 'commit reachability read failed', 'commits or push could not be placed', 'delegation read failed',
  ].map(reason => [`an unchecked reason "${reason}"`, mirrorWith([{ ...turnUnchecked, fact: { ...turnUnchecked.fact, reasons: [reason] } }])]),
  ['an unchecked fact without reasons', mirrorWith([{ ...turnUnchecked, fact: { toolUseId: 'turn t1' } }])],
  ['an unchecked fact without count', mirrorWith([{ ...turnUnchecked, count: undefined }])],
  ['a commit violation', mirrorWith([{ ...turnDefaultTree, kind: 'commit', fact: { shas: ['c1'] } }])],
  ['a commit violation with its checkouts', mirrorWith([{ ...turnDefaultTree, kind: 'commit', fact: { shas: ['c1'] }, checkouts: [{ root: '/repo', branch: 'main' }] }])],
  ['a push violation', mirrorWith([{ ...turnDefaultTree, kind: 'push', fact: { ref: 'refs/remotes/origin/main', before: null, after: 'c1' } }])],
  ['a pr violation', mirrorWith([{ ...turnDefaultTree, kind: 'pr', fact: { number: 1, before: prFields, after: { ...prFields, state: 'MERGED' } } }])],
  ['a violation with agent ids', mirrorWith([{ ...turnDefaultTree, agentIds: [] }])],
  ['a PR snapshot', mirrorWith([turnDefaultTree], { prSnapshot: { unit: { branch: 'feature', issues: [1] }, number: 1, fields: prFields } })],
  ['a fact attributed to a call only', mirrorWith([{ ...turnDefaultTree, toolUseIds: ['call'] }])],
  ['a fact attributed to a call and a turn', mirrorWith([{ ...turnDefaultTree, toolUseIds: ['call', 'turn t1'] }])],
  ['a fact attributed to an empty turn', mirrorWith([{ ...turnDefaultTree, toolUseIds: ['turn '] }])],
  ['an unchecked fact attributed to a call only', mirrorWith([{ ...turnUnchecked, toolUseIds: ['call'], fact: { ...turnUnchecked.fact, toolUseId: 'call' } }])],
  ['an unchecked fact with no reason', mirrorWith([{ ...turnUnchecked, fact: { ...turnUnchecked.fact, reasons: [] } }])],
  ['an unchecked reason with an empty detail', mirrorWith([{ ...turnUnchecked, fact: { ...turnUnchecked.fact, reasons: ['trees read failed before: '] } }])],
  ['checkouts on a default-tree fact', mirrorWith([{ ...turnDefaultTree, checkouts: [] }])],
  ['an unchecked call absent from its attribution', mirrorWith([{ ...turnUnchecked, fact: { ...turnUnchecked.fact, toolUseId: 'turn t2' } }])],
  ['an unknown violation key', mirrorWith([{ ...turnDefaultTree, note: 'x' }])],
] as [string, string][]) {
  // contract: a mirror holding a removed or malformed violation shape seeds no session: the seed names the file as holding no valid session record and writes nothing
  test(`a mirror holding a removed shape is unreadable: ${name}`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feature' }, { session: noFlow, isStateAbsent: true })
    const path = `${records}/s/sid.json`
    world.files.set(path, text)
    await expect(initializeSession(createTestPort(world))).rejects.toThrow(`the session mirror ${path} is unreadable`)
    await expect(initializeSession(createTestPort(world))).rejects.toThrow('it holds no valid session record')
    expect(world.peekSessionState().value).toBeUndefined()
    expect(world.files.get(path)).toBe(text)
  })
}

// contract: a mirror holding the turn-end check's live facts seeds the session with them: a fact seen in several turns, and an unchecked fact with a reason for each end
test('a mirror holding turn default-tree facts and turn unchecked facts seeds the session', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow, isStateAbsent: true })
  const violations = [turnDefaultTree, { ...turnDefaultTree, factId: 'c'.repeat(40), toolUseIds: ['turn t1', 'turn t2'] }, turnUnchecked,
    { ...turnUnchecked, factId: 'd'.repeat(40), fact: { ...turnUnchecked.fact, reasons: ['trees read failed before: index locked', 'trees read failed after: index locked'] } }]
  world.files.set(`${records}/s/sid.json`, mirrorWith(violations))
  await initializeSession(createTestPort(world))
  expect(world.peekSessionState().value).toMatchObject({ sessionId: 'sid', violations })
})

test('the seed from a mirror confirmed missing starts an empty record', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow, isStateAbsent: true })
  world.files.delete(`${records}/s/sid.json`)
  await initializeSession(createTestPort(world))
  expect(world.peekSessionState().value).toMatchObject({ sessionId: 'sid', unit: null })
})

// contract: a declaration whose first state compare misses and whose first rename fails is written all the same, the rename asked again onto the same record, and leaves no temporary file
test('declaration retries a missed state compare and one failed rename without temporary leftovers', async ($, on) => {
  const { files, sessions, runs } = createWorld(on, { branch: 'feature' }, { session: noFlow, casMisses: 1, renameFailures: 1 })
  expect((await declareFlow($, 'small-feature')).deny).toBeUndefined()
  expect(sessions.get('sid')?.unit).toEqual({ branch: 'feature', issues: [] })
  expect([...files.keys()].some(path => path.includes('/.tmp-'))).toBe(false)
  // why: a failed rename is retried onto the same record, so a record moved twice proves the failure reached the declaration.
  const moved = runs.filter(run => run.startsWith('mv ')).map(run => run.split(' ').at(-1))
  expect(moved.length).toBeGreaterThan(new Set(moved).size)
})

// contract: a declaration whose write fails twice with a rename error makes no refusal claim, since a write may have landed: it answers that declare_flow did not finish, naming the error, and that it may have done part of its work
test('a second failed rename answers that declaration did not finish, with its error', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, renameFailures: 2 })
  const answer = await declareFlow($, 'small-feature')
  expect(answer.deny).toBeUndefined()
  for (const part of ['declare_flow did not finish (', 'rename failed', 'it may have done part of its work']) expect(String(answer.result ?? '')).toContain(part)
})

test('classic startup merges the four git watch paths with the existing chain result', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { watchPaths: ['/other'] })
  const result = await $.classic.SessionStart({ source: 'startup' })
  expect(result.watchPaths).toEqual(['/other', `${common}/HEAD`, `${common}/packed-refs`, `${common}/refs`, `${common}/worktrees`])
})

test('strict run records reject malformed boundary facts and retired diagnosis state, and a malformed cached comment row is dropped', () => {
  const session = buildSavedSession()
  const entry = { ...createEmptyUnit(), identity: { branch: 'fix', issues: [1] }, ...diagnosed }
  expect(parseSession({ ...session, units: [entry] })?.units[0]).toEqual(entry)
  for (const broken of [
    { runs: undefined }, { runs: [{ ...diagnoseRuns[0], argv: [] }] }, { runs: [{ ...diagnoseRuns[0], argv: [''] }] },
    { runs: [{ ...diagnoseRuns[0], argv: [7] }] }, { runs: [{ ...diagnoseRuns[0], tree: '' }] },
    { runs: [{ ...diagnoseRuns[0], runId: '../unsafe' }] }, { runs: [{ ...diagnoseRuns[0], at: Infinity }] },
    { runs: [{ ...diagnoseRuns[0], outcome: { kind: 'pass', extra: true } }] },
    { runs: [{ ...diagnoseRuns[0], outcome: { kind: 'fail', code: '1', signal: null } }] },
    { runs: [{ ...diagnoseRuns[0], outcome: { kind: 'timeout', minutes: 0 } }] },
    { runs: [{ ...diagnoseRuns[0], extra: true }] }, { diagnosis: 'retired' },
    { approval: 1 }, { approval: { url: 'url', runId: 'green' } },
  ]) expect(parseSession({ ...session, units: [{ ...entry, ...broken }] })).toBeNull()
  const issue = { title: 'bug', labels: [], comments: [diagnosisComment] }
  expect(parseSession({ ...session, info: { 1: issue } })?.info[1]).toEqual(issue)
  expect(parseSession({ ...session, info: { 1: { ...issue, comments: { error: 'unreadable' } } } })?.info[1]).toEqual({ ...issue, comments: { error: 'unreadable' } })
  for (const comment of [{ url: 'url' }, { ...diagnosisComment, createdAt: 'invalid' }, { ...diagnosisComment, extra: true }]) {
    expect(parseSession({ ...session, info: { 1: { ...issue, comments: [comment] } } })?.info).toEqual({})
  }
})

// contract: a cached issue info row that fails validation is dropped, so the next sync reads it again, while the rest of the record and every non-cache field are still validated
test('a session drops a cached info row that no longer validates and keeps the rest, and stays rejected when a non-cache field is invalid', () => {
  const session = buildSavedSession()
  const good = { title: 'kept', labels: [], subIssues: [{ number: 9, state: 'open', labels: [] }] }
  const stale = { title: 'stale', labels: [], subIssues: [{ state: 'open', labels: ['ready-for-agent'] }] }
  const input = { ...session, info: { 1: good, 2: stale, 3: 'garbage' } }
  expect(parseSession(input)).toEqual({ ...session, info: { 1: good } })
  expect(input.info).toEqual({ 1: good, 2: stale, 3: 'garbage' })
  expect(parseSession({ ...session, info: [] })).toBeNull()
  expect(parseSession({ ...session, info: { 2: stale }, blocked: { edits: -1 } })).toBeNull()
  expect(parseSession({ ...session, info: { 2: stale }, units: [{ identity: { branch: '', issues: [] } }] })).toBeNull()
})

test('run history keeps every argv, newest first and deduplicated, whatever the contribution order', () => {
  const [red, green] = diagnoseRuns
  const other = { ...red!, argv: ['other'], runId: 'other', at: 1.5 }
  expect(retainRuns([green!, other, red!, green!])).toEqual([green, other, red])
  expect(retainRuns([red!, other, green!])).toEqual(retainRuns([other, green!, red!]))
  const tied = { ...green!, runId: 'tied', at: green!.at }
  expect(retainRuns([green!, tied])).toEqual(retainRuns([tied, green!]))
})

test("run history bounds each argv and the total, keeping each argv's earliest red and the unit's earliest red", () => {
  const [red] = diagnoseRuns
  const loop = Array.from({ length: 30 }, (_, index) => ({ ...red!, runId: `loop-${index}`, tree: `t${index}`, at: 10 + index }))
  const kept = retainRuns([red!, ...loop])
  expect(kept).toHaveLength(10)
  expect(kept).toContainEqual(red)
  expect(kept[0]).toEqual(loop[29])
  const others = Array.from({ length: 80 }, (_, index) => ({ ...red!, argv: [`./other-${index}`], runId: `other-${index}`, at: 100 + index }))
  const capped = retainRuns([red!, ...others])
  expect(capped).toHaveLength(50)
  expect(capped).toContainEqual(red)
  expect(capped[0]).toEqual(others[79])
})

test('a pinned red needs its approval and the run identity fields, and a record without it still parses', () => {
  const session = buildSavedSession()
  const { outcome, ...approvedRed } = diagnoseRuns[0]!
  const entry = { ...createEmptyUnit(), identity: { branch: 'fix', issues: [1] }, ...diagnosed }
  expect(parseSession({ ...session, units: [entry] })?.units[0]).toEqual(entry)
  expect(parseSession({ ...session, units: [{ ...entry, approvedRed }] })?.units[0]?.approvedRed).toEqual(approvedRed)
  for (const broken of [
    { approval: undefined, approvedRed }, { approvedRed: { ...approvedRed, outcome: diagnoseRuns[0]!.outcome } },
    { approvedRed: { ...approvedRed, argv: [] } }, { approvedRed: { ...approvedRed, tree: '' } }, { approvedRed: 'red' },
  ]) expect(parseSession({ ...session, units: [{ ...entry, ...broken }] })).toBeNull()
})

test('sessions merge matching command history and prefer this chat for scalar approval', async ($, on) => {
  const { files, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow,
    unit: { runs: [diagnoseRuns[0]], approval: diagnosisComment.url },
    comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
  const base = sessions.get('sid')!
  const identity = { branch: 'feature', issues: [1] }
  for (const [name, evidence] of [
    ['a', { runs: [{ ...diagnoseRuns[0]!, argv: ['other'], runId: 'other', at: 1.5 }] }],
    ['b', { runs: [diagnoseRuns[1]], approval: 'other-comment' }],
  ] as const) files.set(`${records}/s/${name}.json`, JSON.stringify({ ...base, sessionId: name, unit: identity,
    units: [{ ...createEmptyUnit(), identity, ...evidence }],
  }))
  await declareFlow($, 'fix', [1])
  expect(sessions.get('sid')?.units[0]?.runs).toEqual([diagnoseRuns[1], { ...diagnoseRuns[0]!, argv: ['other'], runId: 'other', at: 1.5 }, diagnoseRuns[0]])
  expect(sessions.get('sid')?.units[0]?.approval).toEqual(diagnosed.approval)
  expect(await readFlowStatus($)).toContain('✓ Diagnose')
})

test("merged sessions take the approval and its pinned red from one entry, never another entry's pin", async ($, on) => {
  const { outcome, ...approvedRed } = diagnoseRuns[0]!
  const { files, sessions } = createWorld(on, { branch: 'feature' }, { session: noFlow,
    unit: { runs: [diagnoseRuns[0]], approval: diagnosisComment.url },
    comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
  const base = sessions.get('sid')!
  const identity = { branch: 'feature', issues: [1] }
  files.set(`${records}/s/b.json`, JSON.stringify({ ...base, sessionId: 'b', unit: identity,
    units: [{ ...createEmptyUnit(), identity, runs: [diagnoseRuns[0]], approval: 'other-comment', approvedRed: { ...approvedRed, runId: 'other' } }],
  }))
  await declareFlow($, 'fix', [1])
  expect(sessions.get('sid')?.units[0]?.approval).toEqual(diagnosisComment.url)
  expect(sessions.get('sid')?.units[0]?.approvedRed).toBeUndefined()
})

test('a unit recorded on the default branch stays on it while a parent branch exists, even after re-declaring', async ($, on) => {
  const { sessions } = createWorld(on, { branch: 'b', graph: buildParentGraph() }, { unit: { base: 'c0', baseBranch: 'main' } })
  expect(await readFlowStatus($)).toContain('Slice       c0..b1\n')
  expect((await declareFlow($, 'small-feature', [1])).result).toContain('base from main.')
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
  expect(await readFlowStatus($)).toContain('Slice       c0..b1\n')
})

test('a unit recorded with no base branch keeps its fixed base when its parent branch is merged in', async ($, on) => {
  const graph = buildParentGraph()
  createWorld(on, { branch: 'b', graph }, { unit: { base: 'p1' } })
  expect(await readFlowStatus($)).toContain('Slice       p1..b1\n')
  graph.refs = { ...graph.refs, par: 'p2', b: 'b2' }
  expect(await readFlowStatus($)).toContain('Slice       p1..b2\n')
})

test('re-declaring a unit whose recorded base left its history recomputes the base from its recorded base branch, not the reflog', async ($, on) => {
  const { sessions } = createWorld(on, { branch: 'b', graph: buildParentGraph() }, { unit: { base: 'a1', baseBranch: 'main' } })
  expect((await declareFlow($, 'small-feature', [1])).result).toContain('base from main.')
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'c0', baseBranch: 'main' })
})

test('a unit recorded on the default branch with a base off its first-parent chain keeps that base as the floor of its slice', async ($, on) => {
  const graph = buildParentGraph()
  graph.commits.mm = { parents: ['c0', 'p2'], files: { 'src/par.ts': 'p2', 'src/a.ts': 'a2' } }
  graph.refs = { ...graph.refs, main: 'mm', 'origin/main': 'mm' }
  createWorld(on, { branch: 'b', graph }, { unit: { base: 'p1', baseBranch: 'main' } })
  expect(await readFlowStatus($)).toContain('Slice       p1..b1\n')
})

test('re-declaring a unit recorded with a base and no base branch keeps both and says the base was kept', async ($, on) => {
  const { sessions } = createWorld(on, { branch: 'b', graph: buildParentGraph() }, { unit: { base: 'p1' } })
  expect((await declareFlow($, 'small-feature', [1])).result).toContain('Flow declared: Small feature for #1, base kept from the record.')
  expect(sessions.get('sid')?.units[0]?.base).toBe('p1')
  expect(sessions.get('sid')?.units[0]?.baseBranch).toBeUndefined()
})

/**
 * Fails the session's common-directory read as a corrupt HEAD does.
 * @param argv - The process argv.
 * @returns git's answer for the common-directory read, else nothing.
 */
const failCommonDir: NonNullable<Options['failRun']> = argv => argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir' ? corruptHead : undefined

// contract: regression: a failed common-directory read came back null, the same answer as outside a repository
test('the common-directory read of a corrupt repository is unreadable, naming git\'s error, the walk and the check', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { failRun: failCommonDir })
  expect(await readCommonDir(createTestPort(world))).toEqual({ kind: 'unreadable', failure: {
    what: 'the git common directory', error: `${corruptHead.stderr}; the discovery walk answered: unreadable ${root}/.git`, check: '`git rev-parse --git-common-dir`' } })
})

// contract: outside a repository the common-directory read answers absent, the only answer that proves no repository
test('the common-directory read outside a repository is absent', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { isOutsideRepo: true })
  expect(await readCommonDir(createTestPort(world))).toEqual({ kind: 'absent' })
})

// contract: regression: a session write with the common directory unreadable answered written, as if its mirror were outside a repository
test('a session write with the common directory unreadable answers unmirrored with the failed read', async (_$, on) => {
  const fault = { isArmed: false }
  // why: a flowless session holds no unit, so its own read needs no identity hash and the target reader is the first to meet the fault.
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow, failRun: argv => fault.isArmed ? failCommonDir(argv) : undefined })
  await world.ready
  fault.isArmed = true
  const written = await updateSession(createTestPort(world), session => ({ ...session, gh: 'connected' }))
  expect(written?.kind).toBe('unmirrored')
  expect(written?.kind === 'unmirrored' ? written.error : '').toContain('the git common directory is unreadable')
})

// contract: preservation: pruning with the common directory unreadable removes no record
test('pruning with the common directory unreadable removes no expired mirror and no run file', async (_$, on) => {
  const fault = { isArmed: false }
  // why: a flowless session holds no unit, so its own read needs no identity hash and the target reader is the first to meet the fault.
  const world = createWorld(on, { branch: 'feature' }, { session: noFlow, failRun: argv => fault.isArmed ? failCommonDir(argv) : undefined })
  await world.ready
  const expired = `${records}/s/expired.json`
  world.files.set(expired, JSON.stringify({ ...world.sessions.get('sid')!, sessionId: 'expired', unit: null, units: [] }))
  world.modified.set(expired, world.clock.now() - temporaryExpiryMs - 1)
  const run = `${records}/runs/1-1-gone.json`
  world.files.set(run, 'run file')
  fault.isArmed = true
  await pruneRecords(createTestPort(world))
  expect(world.files.has(expired)).toBe(true)
  expect(world.files.has(run)).toBe(true)
})
