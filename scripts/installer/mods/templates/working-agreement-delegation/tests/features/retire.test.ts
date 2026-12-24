import { expect } from 'claude-code/testing'
import { reportStalledUnits } from '../../hooks/core/liveness'
import { callModTool, readRevision, runFlowCommand, settleWhileClockRuns } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, buildStat, coordinatorHost, createGate, createTestPort, hashIdentity, records, scopeFile, testEpoch, makeUnitBoxes, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'
import { mailBox, unitAt } from '../support/mail'
import { aside, branch, claudeDir, createScene, delegate, failing, finishByHand, github, isIntact, listDeletions, mailArchive, repository, stamp, transcripts, worktree } from '../support/retire'
import type { Scene } from '../support/retire'
import { reports } from '../support/liveness-lifecycle'

test('a delegating coordinator retires an in-scope unit: session closed, checkout aside, a delegated decision, and a fresh spawn after', async ($, on) => {
  const scene = await createScene(on)
  const { world, session } = scene
  delegate(world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'cut from the wrong base', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(world.runs).toContain('herdr workspace close w1')
  expect(await readRevision(world, `refs/retired/12/${stamp}`)).toBe('u1')
  expect(outcome.text).toContain(`Resume the work with: git -C '${aside}' switch -c 'restored/12/${stamp}'`)
  expect(outcome.text).toContain(`Reclaim its disk with: git worktree remove --force '${aside}'`)
  expect(scene.checkout.worktrees?.[aside]).toEqual({ branch: 'HEAD', head: 'u1', dirty: { 'src/new.ts': 'new' } })
  const comment = world.runs.find(run => run.startsWith('gh issue comment 12 --body ## Delegated decision')) ?? ''
  expect(comment).toContain('### Reason\ncut from the wrong base')
  expect(comment).toContain(`refs/retired/12/${stamp}`)
  expect(outcome.text).toContain('The delegated decision is posted https://github.com/o/r/issues/12#issuecomment-9')
  expect(listDeletions(world)).toEqual([])
  expect(await readRevision(world, branch)).toBe('')
  for (const path of ['spawn/12.json', `s/${session}.json`, `u/${await hashIdentity(branch, [12])}.json`]) expect(world.files.has(`${records}/${path}`)).toBe(false)
  expect(world.files.has(`${transcripts}/${session}.jsonl`)).toBe(false)
  const planned = (await callModTool($, 'plan')).text.split('\n').find(line => line.startsWith('#12 ')) ?? ''
  expect(planned).toContain('can start now')
  expect(planned).not.toContain('.retired-')
  expect(((await runFlowCommand($, 'report')).text ?? '').split('\n').filter(line => line.includes('.retired-') && !/^\s*Retired /.test(line))).toEqual([])
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(world.runs.find(run => run.startsWith('herdr agent start issue-12'))).toContain(`--session-id ${session}`)
  // why: a create on the branch, never an open of a listed checkout, so the respawn neither reuses the retired checkout nor its path.
  expect(world.runs.filter(run => run.startsWith('herdr worktree') && run.includes('--label wa-spawn:12'))).toEqual([
    `herdr worktree create --cwd /repo --branch ${branch} --base ${branch} --label wa-spawn:12 --no-focus`])
  expect(await readRevision(world, branch)).not.toBe('')
  expect(scene.checkout.worktrees?.[aside]).toEqual({ branch: 'HEAD', head: 'u1', dirty: { 'src/new.ts': 'new' } })
})

// contract: retire_unit after a handoff removes the conversation and mirror of the recorded session and of the derived one a later spawn would start, so that spawn starts it fresh, never resuming the old conversation
test('a unit whose handoff rebound its spawn record is retired as both sessions, and the next spawn starts afresh', async ($, on) => {
  const scene = await createScene(on)
  const { world, session } = scene
  delegate(world, [12])
  const handed = 'handed-off'
  world.files.set(`${records}/s/${handed}.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/s/${session}.json`) ?? '{}') as Record<string, unknown>, sessionId: handed }))
  world.files.set(`${transcripts}/${handed}.jsonl`, '{}\n')
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: handed, predecessors: [session], path: worktree }))
  makeUnitBoxes(world, 12)
  seedHostRecord(world, session, JSON.stringify({ ...coordinatorHost, pid: 301, pidStart: '8001' }))
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'handed off', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect([handed, session].flatMap(each => [world.files.has(`${transcripts}/${each}.jsonl`), world.files.has(`${records}/s/${each}.json`)])).toEqual([false, false, false, false])
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(world.runs.find(run => run.startsWith('herdr agent start issue-12'))).toContain(`--session-id ${session}`)
})

// contract: retire_unit retires a unit whose spawned session declared another unit, a broken binding, from the branch its workspace has checked out
test('a unit whose spawned session declared another unit is retired from its workspace branch', async ($, on) => {
  const scene = await createScene(on)
  const { world, session } = scene
  delegate(world, [12])
  const path = `${records}/s/${session}.json`
  const identity = { branch, issues: [13] }
  world.files.set(path, JSON.stringify({ ...JSON.parse(world.files.get(path) ?? '{}') as Record<string, unknown>, unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [] }] }))
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'broken binding', cost: 'low' })
  expect({ outcome, tip: await readRevision(world, branch) }).toEqual({ outcome: { text: expect.stringContaining('Retired #12\'s unit'), isError: false }, tip: '' })
})

// contract: retire_unit refuses, naming the session and changing nothing, while a session a handoff superseded runs on its own in another process than its unit's
test('a unit whose superseded session runs on its own is not retired, naming that session', async ($, on) => {
  const scene = await createScene(on)
  const { world, session } = scene
  delegate(world, [12])
  const handed = 'handed-off'
  world.files.set(`${records}/s/${handed}.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/s/${session}.json`) ?? '{}') as Record<string, unknown>, sessionId: handed }))
  world.files.set(`${transcripts}/${handed}.jsonl`, '{}\n')
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: handed, predecessors: [session], path: worktree }))
  makeUnitBoxes(world, 12)
  seedHostRecord(world, handed, JSON.stringify(coordinatorHost))
  world.files.set('/proc/201/stat', buildStat(201, '7100'))
  seedHostRecord(world, session, JSON.stringify({ ...coordinatorHost, pid: 201, pidStart: '7100' }))
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'handed off', cost: 'low' }))
    .toEqual({ text: expect.stringContaining(`#12's superseded session ${session} runs on its own, in another process than its unit's, so its conversation is not removed; nothing was removed`), isError: true })
  expect(await isIntact(scene)).toBe(true)
})

// contract: retire_unit retires the spawned unit's branch, never a stale branch of the same issue whose name sorts first, and leaves that stale branch untouched
test('a stale branch of the issue that sorts first is left untouched, and the unit\'s own branch is retired', async ($, on) => {
  const stale = 'feat/12-a-stale-try'
  const scene = await createScene(on, {}, repository({ refs: { main: 'm0', 'origin/main': 'm0', [branch]: 'u1', [stale]: 'm0' } }))
  delegate(scene.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(await readRevision(scene.world, `refs/retired/12/${stamp}`)).toBe('u1')
  expect(await readRevision(scene.world, stale)).toBe('m0')
  expect(await readRevision(scene.world, branch)).toBe('')
})

/**
 * Removes the scene's unit session record, so its unit reads as spawned but not declared.
 * @param scene - The scene.
 */
const undeclare = (scene: Scene): void => { scene.world.files.delete(`${records}/s/${scene.session}.json`) }

// contract: retire_unit removes nothing while the unit branch is unknown: an undeclared unit with no workspace and a branch spawn never named so
test('an undeclared unit with no workspace whose branch is not the name spawn gives it is not retired, and nothing is removed', async ($, on) => {
  const renamed = 'feat/12-renamed-by-hand'
  const checkout = repository({ refs: { main: 'm0', 'origin/main': 'm0', [renamed]: 'u1' } })
  checkout.worktrees = { '/repo': { branch: 'main' } }
  const scene = await createScene(on, {}, checkout, { isAbsent: true })
  undeclare(scene)
  delegate(scene.world, [12])
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(refused).toEqual({ text: expect.stringContaining(`none of ${renamed} is the exact name spawn gives it, ${branch}`), isError: true })
  expect(refused.text).toContain('nothing was removed')
  expect(await readRevision(scene.world, renamed)).toBe('u1')
  expect(scene.world.files.has(`${records}/spawn/12.json`)).toBe(true)
  expect(listDeletions(scene.world)).toEqual([])
})

// contract: retire_unit removes nothing while the unit host lists more than one unit of the issue, naming each
test('a unit the host lists twice is not retired, naming both, and nothing is removed', async ($, on) => {
  const scene = await createScene(on)
  scene.workspaces.push({ id: 'w2', label: 'wa-spawn:12', path: worktree, agent: { status: 'idle', name: 'issue-12' } })
  delegate(scene.world, [12])
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(refused).toEqual({ text: expect.stringContaining(`two units of #12 are listed: \`herdr workspace close w1\`, \`herdr workspace close w2\`; close the stray one`), isError: true })
  expect(refused.text).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
  expect(listDeletions(scene.world)).toEqual([])
  expect(scene.world.runs.filter(run => run.startsWith('herdr workspace close'))).toEqual([])
})

// contract: retire_unit removes nothing when the undeclared unit's workspace checkout was switched to a branch not named for the issue, naming the checkout and its branch
test('an undeclared unit whose workspace checkout was switched to another branch is not retired, naming the checkout and its branch', async ($, on) => {
  const checkout = repository({ refs: { main: 'm0', 'origin/main': 'm0', [branch]: 'u1', other: 'm0' } })
  checkout.worktrees = { ...checkout.worktrees, [worktree]: { branch: 'other' } }
  const scene = await createScene(on, {}, checkout)
  undeclare(scene)
  delegate(scene.world, [12])
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(refused).toEqual({ text: expect.stringContaining(`its workspace checkout ${worktree} is on other`), isError: true })
  expect(refused.text).toContain("may hold #12's uncommitted work; check it out on #12's unit branch or set it aside by hand; nothing was removed")
  expect(await readRevision(scene.world, branch)).toBe('u1')
  expect(listDeletions(scene.world)).toEqual([])
})

// contract: retire_unit refuses, changing nothing, while the unit branch's reflog cannot be read, never reading it as a branch that never moved
test("a unit whose branch's reflog exits 128 is not retired, and nothing is removed", async ($, on) => {
  const scene = await createScene(on, { failRun: argv => argv.slice(2).join(' ') === `log --walk-reflogs --format=%gs refs/heads/${branch} --`
    ? { exitCode: 128, stderr: 'fatal: lock held' } : undefined })
  delegate(scene.world, [12])
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`the reflog of ${branch} is unreadable: fatal: lock held; check git reflog refs/heads/${branch}`)
  expect(await isIntact(scene)).toBe(true)
  expect(listDeletions(scene.world)).toEqual([])
})

// contract: retire_unit refuses as unknown, naming the record and changing nothing, while a superseded session's host record cannot be read
test('a unit whose superseded session\'s host record cannot be read is not retired, and says whether it runs is unknown', async ($, on) => {
  const fault = { path: '' }
  const scene = await createScene(on, { failRead: path => path === fault.path })
  const { world, session } = scene
  fault.path = `${records}/dhost/${session}.json`
  delegate(world, [12])
  const handed = 'handed-off'
  world.files.set(`${records}/s/${handed}.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/s/${session}.json`) ?? '{}') as Record<string, unknown>, sessionId: handed }))
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: handed, predecessors: [session], path: worktree }))
  makeUnitBoxes(world, 12)
  seedHostRecord(world, session, JSON.stringify(coordinatorHost))
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'handed off', cost: 'low' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`whether #12's superseded session ${session} runs on its own is unknown: the host record ${records}/dhost/${session}.json is unreadable: `)
  expect(refused.text).toContain('; nothing was removed; continue it in its worktree, or integrate it')
  expect(await isIntact(scene)).toBe(true)
})

// contract: retire_unit refuses as unknown, naming the host record and the remedy and changing nothing, while a session a handoff superseded has no host record
test('a unit whose superseded session has no host record is not retired, naming the record and the remedy', async ($, on) => {
  const scene = await createScene(on)
  const { world, session } = scene
  delegate(world, [12])
  const handed = 'handed-off'
  world.files.set(`${records}/s/${handed}.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/s/${session}.json`) ?? '{}') as Record<string, unknown>, sessionId: handed }))
  world.files.set(`${transcripts}/${handed}.jsonl`, '{}\n')
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: handed, predecessors: [session], path: worktree }))
  makeUnitBoxes(world, 12)
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'handed off', cost: 'low' })).toEqual({ isError: true,
    text: expect.stringContaining(`whether #12's superseded session ${session} runs on its own is unknown, as it has no host record ${records}/dhost/${session}.json; `
      + 'nothing was removed; continue it in its worktree, or integrate it') })
  expect(await isIntact(scene)).toBe(true)
})

for (const [name, text] of [['not JSON', '{'], ['no valid record', '{"sessionId":"x"}']] as const) {
  // contract: retire_unit refuses, naming the file and changing nothing, while a session mirror is not JSON or no valid record
  test(`a session mirror that is ${name} refuses the retirement, naming the file, and nothing is removed`, async ($, on) => {
    const scene = await createScene(on)
    const { world } = scene
    delegate(world, [12])
    const path = `${records}/s/broken.json`
    world.files.set(path, text)
    const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain(`the session mirror ${path} is unreadable`)
    expect(refused.text).toContain('nothing was removed')
    expect(refused.text).not.toMatch(/delete it|remove it/i)
    expect(world.files.get(path)).toBe(text)
    expect(await isIntact(scene)).toBe(true)
  })
}

// contract: retiring a unit removes its stall record, so the unit spawned after it is reported afresh
test('retirement removes the unit\'s stall record', async ($, on) => {
  const scene = await createScene(on)
  delegate(scene.world, [12])
  scene.world.files.set(`${records}/stalls/12.json`, JSON.stringify({ v: 1, session: scene.session, stall: 'turn', key: `${scene.session}:turn:1` }))
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'stalled', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(scene.world.files.has(`${records}/stalls/12.json`)).toBe(false)
})

// contract: retiring a unit moves its mailbox's boxes into the archive under its address, keeps its sequence file, and says how many messages it moved
test('retirement archives the unit\'s mailbox, counting unread, read and invalid messages, and keeps its sequence', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  for (const path of ['new/a.1.json', 'cur/b.1.json', 'cur/c.1.json', 'bad/d.1.json']) world.files.set(`${mailBox(12)}/${path}`, '{}')
  world.files.set(`${mailBox(12)}/seq.json`, '7')
  expect((await runFlowCommand($, 'retire #12')).text).toContain('- 1 unread, 2 read and 1 invalid message(s) in its mailbox, moved into the archive')
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  expect([...world.files.keys()].filter(path => path.startsWith(`${mailBox(12)}/`))).toEqual([`${mailBox(12)}/seq.json`])
  const archived = [...world.files.keys()].filter(path => /\/retired\/12-[^/]+-mail\//.test(path)).map(path => path.replace(/^.*-mail\//, '')).sort()
  expect(archived).toEqual(['bad/d.1.json', 'cur/b.1.json', 'cur/c.1.json', 'new/a.1.json'].map(path => `${unitAt(12)}/${path}`))
  expect(world.runs.find(run => run.startsWith('gh issue comment 12 --body ## Delegated decision'))).toContain('1 unread, 2 read and 1 invalid message(s) move into the archive')
})

// contract: the archive record lists the core records op 6 released, the unit's declaration and its session's mirror among them
test('the archive record lists what the core released', async ($, on) => {
  const scene = await createScene(on)
  delegate(scene.world, [12])
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  const archive = JSON.parse(scene.world.files.get(`${records}/retired/12-${stamp}.json`) ?? '{}') as { released?: string[] }
  expect(archive.released).toEqual(expect.arrayContaining([`${records}/u/${await hashIdentity(branch, [12])}.json`, `${records}/s/${scene.session}.json`]))
})

// contract: retire_unit on a nested issue the scope admitted through an ancestor takes it out of the scope's admitted issues
test('retiring a nested unit drops its admission from the scope', async ($, on) => {
  const scene = await createScene(on, { parents: { 12: 30, 30: 1 } })
  scene.world.files.set(scopeFile('sid'), JSON.stringify({ ...JSON.parse(buildScope('sid', [1])) as object, admitted: [12] }))
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).text).toContain('Retired #12\'s unit')
  const scope = JSON.parse(scene.world.files.get(scopeFile('sid')) ?? '{}') as { issues?: number[]; admitted?: number[] }
  expect(scope.issues).toEqual([1])
  expect(scope.admitted).toBeUndefined()
})

// contract: a superseded session whose host record names another pid namespace, as one from before a container rebuild does, refuses the retirement through the core's probe before the workspace closes or the branch and checkout move, naming the record
test('a unit whose superseded session\'s host record is foreign is not retired, and nothing moves', async ($, on) => {
  const scene = await createScene(on)
  const { world, session } = scene
  delegate(world, [12])
  const handed = 'handed-off'
  world.files.set(`${records}/s/${handed}.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/s/${session}.json`) ?? '{}') as Record<string, unknown>, sessionId: handed }))
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, isPrompted: true, mode: 'default', model: 'default', sessionId: handed, predecessors: [session], path: worktree }))
  makeUnitBoxes(world, 12)
  seedHostRecord(world, session, JSON.stringify({ ...coordinatorHost, pidns: 'pid:[4026532999]' }))
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'handed off', cost: 'low' })
  expect(refused).toEqual({ text: expect.stringContaining(`the core would refuse to release #12's records: whether #12's session ${session} ended is unknown`), isError: true })
  expect(refused.text).toContain(`${records}/host/${session}.json`)
  expect(world.runs).not.toContain('herdr workspace close w1')
  expect(await readRevision(world, `refs/retired/12/${stamp}`)).toBe('')
  expect(await isIntact(scene)).toBe(true)
})

// contract: a unit whose session never recorded a process is retired once its workspace closes, the core releasing its records
test('a unit whose session has no host record is retired and released', async ($, on) => {
  const scene = await createScene(on)
  delegate(scene.world, [12])
  expect(scene.world.files.has(`${records}/host/${scene.session}.json`)).toBe(false)
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(scene.world.files.has(`${records}/s/${scene.session}.json`)).toBe(false)
  expect(scene.world.files.has(`${records}/u/${await hashIdentity(branch, [12])}.json`)).toBe(false)
})

// contract: a core record the release could not read refuses the retirement before its session closes or anything moves, naming the path
test('an unreadable core record refuses the retirement before anything moves', async ($, on) => {
  const reported = `${records}/reported/${encodeURIComponent(branch)}.json`
  const scene = await createScene(on, { listFails: directory => directory === `${records}/reported`, statFails: path => path === reported })
  delegate(scene.world, [12])
  scene.world.files.set(reported, '[]')
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`${reported} could not be read, so whether the release must remove it is unknown`), isError: true })
  expect(scene.world.runs).not.toContain('herdr workspace close w1')
  expect(await readRevision(scene.world, `refs/retired/12/${stamp}`)).toBe('')
  expect(await isIntact(scene)).toBe(true)
})

// contract: retirement moves the unit's checkout aside with its uncommitted files and never removes a worktree or force-deletes a branch
test('retirement keeps the checkout aside and never deletes a worktree or force-deletes the branch', async ($, on) => {
  const scene = await createScene(on)
  delegate(scene.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(listDeletions(scene.world)).toEqual([])
  const kept = Object.entries(scene.checkout.worktrees ?? {}).find(([path]) => path.startsWith(`${worktree}.retired-`))?.[1]
  expect(kept?.dirty).toEqual({ 'src/new.ts': 'new' })
})

// contract: a mailbox move that fails after the work is set aside leaves the archive record, so /flow report lists the retirement with its resume and reclaim commands, and the reply lists what is left, the spawn record last
test('a retirement that stops on a failed step is reported stopped and listed by /flow report', async ($, on) => {
  const { world } = await createScene(on, { renameFails: target => target.startsWith(`${mailArchive}/`) })
  delegate(world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('retire_unit stopped: #12\'s retirement: session stopped; '), isError: true })
  expect(outcome.text).not.toContain('refused')
  expect(outcome.text).toContain('archive record written; removing its mailbox, records and transcript failed')
  expect(outcome.text).toContain(`retirement ${stamp} of #12's unit is unfinished (branch ${branch}): its archive record is ${records}/retired/12-${stamp}.json`)
  expect(outcome.text.split('\n').at(-1)).toMatch(new RegExp(`^\\d+\\. last, remove the spawn record ${records}/spawn/12\\.json$`))
  expect(outcome.text).toContain(`Resume the work with: git -C '${aside}' switch -c`)
  expect((await runFlowCommand($, 'report')).text).toContain(`Retired`)
  expect((await runFlowCommand($, 'report')).text).toContain(`reclaim: git worktree remove --force '${aside}'`)
})

// contract: a core record whose release fails after the work is set aside leaves the archive record, so /flow report lists the retirement, and the reply names the core's stop with the records to remove by hand, in order, the spawn record last
test('a retirement whose core release stops is reported stopped and listed by /flow report', async ($, on) => {
  const { world } = await createScene(on, { renameFails: target => target.startsWith(`${records}/u/.tmp-`) })
  delegate(world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('retire_unit stopped: #12\'s retirement: session stopped; '), isError: true })
  expect(outcome.text).toContain(`archive record written; releasing its core records stopped: cannot move ${records}/u/${await hashIdentity(branch, [12])}.json`)
  expect(outcome.text).toContain(`remove by hand, in this order: '${records}/u/${await hashIdentity(branch, [12])}.json'`)
  expect(outcome.text.split('\n').at(-1)).toMatch(new RegExp(`^\\d+\\. last, remove the spawn record ${records}/spawn/12\\.json$`))
  expect((await runFlowCommand($, 'report')).text).toContain(`reclaim: git worktree remove --force '${aside}'`)
})

/**
 * Reads the dispatched close issue 12's spawn record carries.
 * @param world - The world.
 * @returns The field as written, or undefined.
 */
const readDispatched = (world: World): unknown => (JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}') as { closeDispatched?: unknown }).closeDispatched

/**
 * Steps the world's clock, settling before and after each step, so a call waiting on it is observed between steps.
 * @param world - The world.
 * @param count - How many steps.
 * @param ms - Each step's length.
 */
async function stepClock(world: World, count: number, ms: number): Promise<void> {
  if (!count) return
  await world.clock.settle()
  await world.clock.advance(ms)
  await world.clock.settle()
  await stepClock(world, count - 1, ms)
}

// contract: a retirement goes on past its workspace close only once herdr no longer lists the workspace, even while it lists it with no agent
test('a workspace listed with no agent after its close holds the retirement until herdr drops it', async ($, on) => {
  const holder: { scene?: Scene } = {}
  const closing = createGate()
  // why: herdr answers the close at once and its agent goes with it, but its listing drops the workspace only two seconds later.
  const onClose = (): void => {
    const scene = holder.scene
    if (!scene) return
    delete scene.workspaces[0]?.agent
    closing.open()
    void scene.world.clock.sleep(2000).then(() => { scene.workspaces.splice(0) })
  }
  const scene = await createScene(on, {}, repository(), { isCloseIgnored: true, onClose })
  holder.scene = scene
  delegate(scene.world, [12])
  const answer: { text?: string } = {}
  const retiring = callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }).then(outcome => { answer.text = outcome.text })
  await closing.promise
  await stepClock(scene.world, 4, 250)
  expect(answer.text).toBeUndefined()
  expect(scene.workspaces.map(each => each.id)).toEqual(['w1'])
  expect(Object.keys(scene.checkout.worktrees ?? {}).filter(path => path.includes('.retired-'))).toEqual([])
  expect(scene.world.runs.some(run => run.includes('refs/retired/'))).toBe(false)
  expect(await isIntact(scene)).toBe(true)
  await stepClock(scene.world, 8, 250)
  await retiring
  expect(answer.text).toContain('Retired #12\'s unit')
  expect(scene.checkout.worktrees?.[worktree]).toBeUndefined()
  expect(Object.keys(scene.checkout.worktrees ?? {}).filter(path => path.includes('.retired-'))).toHaveLength(1)
  expect(scene.world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

// contract: a workspace still listed when its close's deadline passes stops the retirement, never a refusal, with its checkout, branch and records untouched, its dispatched close kept and no retiring mark; retire_unit again retries the close, keeping its first dispatch time, and completes once herdr drops the workspace
test('a workspace still listed at the close deadline stops the retirement, and retire_unit again retries the close', async ($, on) => {
  const herdr: { isDropping: boolean; seen: unknown[] } = { isDropping: false, seen: [] }
  const holder: { scene?: Scene } = {}
  // why: herdr keeps the workspace listed until the test lets it drop it, as a retried close then does.
  const onClose = (): void => {
    const scene = holder.scene
    if (!scene || !herdr.isDropping) return
    herdr.seen.push(readDispatched(scene.world))
    scene.workspaces.splice(0)
  }
  const scene = await createScene(on, {}, repository(), { isCloseIgnored: true, onClose })
  holder.scene = scene
  delegate(scene.world, [12])
  const outcome = await settleWhileClockRuns(scene.world, callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }))
  const dispatched = readDispatched(scene.world)
  expect(dispatched).toEqual({ since: expect.any(String), handle: 'workspace:w1', origin: 'retire' })
  const { since } = dispatched as { since: string }
  expect(outcome).toEqual({ text: expect.stringContaining(`retire_unit stopped: #12's workspace close is unconfirmed since ${since}: `), isError: true })
  expect(outcome.text).toContain('workspace:w1 was still listed 30 s after `herdr workspace close w1`')
  expect(outcome.text).toContain('its checkout, branch and records are untouched')
  expect(outcome.text).not.toContain('refused')
  expect(await isIntact(scene)).toBe(true)
  expect(JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}')).not.toHaveProperty('retiring')
  expect(scene.world.runs.some(run => run.includes('refs/retired/') || run.startsWith('gh issue comment'))).toBe(false)
  herdr.isDropping = true
  const again = await settleWhileClockRuns(scene.world, callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }))
  expect(again).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(scene.world.runs.filter(run => run === 'herdr workspace close w1')).toHaveLength(2)
  expect(herdr.seen).toEqual([dispatched])
  expect(scene.world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

// contract: a branch that moves while the unit's session closes stops the retirement before anything is kept aside
test('a tip that moves during the close stops the retirement', async ($, on) => {
  const checkout = repository({ commits: { m0: { parents: [], files: {} }, u1: { parents: ['m0'], files: { a: '1' } }, u2: { parents: ['u1'], files: { a: '2' } } } })
  const onClose = (): void => { if (checkout.graph) checkout.graph = { ...checkout.graph, refs: { ...checkout.graph.refs, [branch]: 'u2' } } }
  const scene = await createScene(on, {}, checkout, { onClose })
  delegate(scene.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining(`#12's retirement: session stopped; `
    + `checkout kept at '${worktree}' and branch ${branch} kept; re-reading the plan failed: ${branch} or its worktree changed while the session closed`), isError: true })
  expect(await readRevision(scene.world, branch)).toBe('u2')
  expect(scene.checkout.worktrees?.[worktree]).toBeDefined()
  expect(scene.world.runs.some(run => run.includes('refs/retired/'))).toBe(false)
})

// contract: a unit workspace whose path is not the branch's worktree is refused before its session is closed
test('a workspace path that differs from the branch\'s worktree is refused', async ($, on) => {
  const scene = await createScene(on, {}, repository(), { path: '/wt/elsewhere' })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('workspace holds \'/wt/elsewhere\''), isError: true })
  expect(outcome.text).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
  expect(scene.world.runs.some(run => run.startsWith('herdr workspace close'))).toBe(false)
})

// contract: a session running in its unit's workspace never retires that unit, even when the workspace's path is not the branch's worktree
test('a session in the unit\'s workspace cannot retire it', async ($, on) => {
  const scene = await createScene(on, { cwd: '/wt/elsewhere/src' }, repository(), { path: '/wt/elsewhere' })
  expect((await runFlowCommand($, 'retire 12')).text).toContain('never retires itself')
  expect(await isIntact(scene)).toBe(true)
})

// contract: a session in a subdirectory of its unit's worktree never retires that unit
test('a session under the unit\'s worktree cannot retire it', async ($, on) => {
  const scene = await createScene(on, { cwd: `${worktree}/src` })
  expect((await runFlowCommand($, 'retire 12')).text).toContain('never retires itself')
  expect(await isIntact(scene)).toBe(true)
})

// contract: outside a unit host the mod cannot stop a unit's session, so the user's /flow retire is refused and removes nothing
test('/flow retire outside a unit host is refused and changes nothing', async ($, on) => {
  const scene = await createScene(on, { herdrEnv: { CLAUDE_CONFIG_DIR: claudeDir } })
  const reply = (await runFlowCommand($, 'retire 12 u1')).text
  expect(reply).toContain('runs in no unit host')
  expect(reply).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
  expect(listDeletions(scene.world)).toEqual([])
})

// contract: a branch with no worktree of its own whose detached checkout still holds its tip is refused, the checkout named, nothing removed
test('a detached checkout of the unit with no workspace is refused', async ($, on) => {
  const checkout = repository()
  checkout.worktrees = { '/repo': { branch: 'main' }, [worktree]: { branch: 'HEAD', head: 'u1', dirty: { 'src/new.ts': 'new' } } }
  const scene = await createScene(on, {}, checkout, { isAbsent: true })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`the checkout at '${worktree}' #12's session worked in is detached at u1`), isError: true })
  expect(outcome.text).toContain('nothing was removed')
  expect(await readRevision(scene.world, branch)).toBe('u1')
  expect(scene.checkout.worktrees?.[worktree]?.dirty).toEqual({ 'src/new.ts': 'new' })
  expect(scene.world.runs.some(run => run.includes('refs/retired/'))).toBe(false)
})

// contract: a unit whose session still runs with no herdr workspace the mod can close is refused, and its checkout is not moved under it
test('a live session without a workspace is refused', async ($, on) => {
  const unitProcess = { pid: 300, pidStart: '8000' }
  const scene = await createScene(on, {}, repository(), { isAbsent: true })
  delegate(scene.world, [12])
  seedHostRecord(scene.world, scene.session, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  scene.world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('#12\'s session still runs'), isError: true })
  expect(outcome.text).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
  expect(scene.world.runs.some(run => run.includes('refs/retired/'))).toBe(false)
})

// contract: a unit with no workspace whose session recorded no process may still run, so it is refused, and the preview never says there is no session to close
test('a session of unknown liveness without a workspace is refused', async ($, on) => {
  const scene = await createScene(on, {}, repository(), { isAbsent: true })
  delegate(scene.world, [12])
  const preview = (await runFlowCommand($, 'retire #12')).text ?? ''
  expect(preview).toContain('- its session may still run with no workspace on the unit host to close, so retiring it is refused')
  expect(preview).not.toContain('no session to close')
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('#12\'s session may still run'), isError: true })
  expect(outcome.text).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
})

// contract: a unit with no workspace whose recorded process has ended is retired, its checkout moved aside
test('a session whose process ended is retired without a workspace', async ($, on) => {
  const scene = await createScene(on, {}, repository(), { isAbsent: true })
  delegate(scene.world, [12])
  seedHostRecord(scene.world, scene.session, JSON.stringify({ ...coordinatorHost, pid: 301, pidStart: '8001' }))
  expect((await runFlowCommand($, 'retire #12')).text).toContain('- no session to close: its recorded process has ended')
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(scene.checkout.worktrees?.[aside]?.dirty).toEqual({ 'src/new.ts': 'new' })
})

// contract: a branch with no worktree whose checkout is detached at an older commit, as a stopped rebase, a bisect or a checkout of HEAD~n leaves it, is refused and named
test('a checkout detached at an ancestor of the tip with no workspace is refused', async ($, on) => {
  const checkout = repository()
  checkout.worktrees = { '/repo': { branch: 'main' }, [worktree]: { branch: 'HEAD', head: 'm0', dirty: { 'src/new.ts': 'new' } } }
  const scene = await createScene(on, {}, checkout, { isAbsent: true })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`the checkout at '${worktree}' #12's session worked in is detached at m0`), isError: true })
  expect(outcome.text).toContain('nothing was removed')
  expect(await readRevision(scene.world, branch)).toBe('u1')
  expect(scene.world.runs.some(run => run.includes('refs/retired/'))).toBe(false)
})

// contract: an unrelated detached checkout does not block a retirement whose transcript identifies the unit's own checkout
test('an unrelated detached checkout does not block a unit whose transcript identifies its checkout', async ($, on) => {
  const checkout = repository()
  checkout.worktrees = { ...checkout.worktrees, '/wt/feat/13-rebasing': { branch: 'HEAD', head: 'm0', dirty: { 'b.ts': 'mid-rebase' } } }
  const scene = await createScene(on, {}, checkout)
  delegate(scene.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(scene.checkout.worktrees?.['/wt/feat/13-rebasing']).toEqual({ branch: 'HEAD', head: 'm0', dirty: { 'b.ts': 'mid-rebase' } })
  expect(scene.checkout.worktrees?.[aside]?.dirty).toEqual({ 'src/new.ts': 'new' })
})

// contract: when no transcript identifies the unit's checkout and its branch has no worktree, any linked checkout with a detached HEAD blocks the retirement, since it may hold the unit's work
test('a detached linked checkout elsewhere blocks retiring a branch with no worktree', async ($, on) => {
  const checkout = repository()
  checkout.worktrees = { '/repo': { branch: 'main' }, '/wt/bisect': { branch: 'HEAD', head: 'm0' } }
  const scene = await createScene(on, {}, checkout, { isAbsent: true })
  delegate(scene.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('the checkout at \'/wt/bisect\' is detached at m0'), isError: true })
  expect(await readRevision(scene.world, branch)).toBe('u1')
})

// contract: the checkout the unit's session worked in, switched to another branch, is refused and named, whatever its HEAD
test('the unit\'s checkout switched to another branch with no workspace is refused', async ($, on) => {
  const checkout = repository({ refs: { main: 'm0', 'origin/main': 'm0', [branch]: 'u1', 'feat/other-work': 'u1' }, created: { [branch]: 'main' } })
  checkout.worktrees = { '/repo': { branch: 'main' }, [worktree]: { branch: 'feat/other-work', dirty: { 'src/new.ts': 'new' } } }
  const scene = await createScene(on, {}, checkout, { isAbsent: true })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`the checkout at '${worktree}' #12's session worked in is on feat/other-work`), isError: true })
  expect(await readRevision(scene.world, branch)).toBe('u1')
  expect(scene.checkout.worktrees?.[worktree]?.dirty).toEqual({ 'src/new.ts': 'new' })
})

// contract: a retirement whose tip ref cannot be written stops before the checkout moves, and, its session already stopped, says what it kept instead of that nothing was removed
test('a tip ref that cannot be written stops the retirement before the checkout moves', async ($, on) => {
  const checkout = repository()
  if (checkout.graph) checkout.graph.refs[`refs/retired/12/${stamp}`] = 'm0'
  const scene = await createScene(on, {}, checkout)
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`#12's retirement: session stopped; checkout kept at '${worktree}' and branch ${branch} kept; `
    + `keeping the tip as refs/retired/12/${stamp} failed`), isError: true })
  expect(outcome.text).not.toContain('refused')
  expect(outcome.text).not.toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
})

// contract: a checkout git cannot move aside, as one holding submodules, keeps its branch and names the step that completed
test('a checkout that cannot be moved keeps the branch and names the ref already kept', async ($, on) => {
  const checkout = repository()
  checkout.worktrees = { ...checkout.worktrees, [aside]: { branch: 'HEAD', head: 'm0' } }
  const scene = await createScene(on, {}, checkout)
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`#12's retirement: session stopped; tip of ${branch} kept as refs/retired/12/${stamp}; `
    + `checkout kept at '${worktree}' and branch ${branch} kept; moving the checkout aside to '${aside}' failed`), isError: true })
  expect(await isIntact(scene)).toBe(true)
})

// contract: a branch that moves after the plan was re-read is kept, its checkout moved aside and listed by /flow report, and the retirement reported as stopped; the steps it lists, done by hand, keep both the saved and the moved tip before the branch goes
test('a branch that moves before its deletion is kept', async ($, on) => {
  const checkout = repository({ commits: { m0: { parents: [], files: {} }, u1: { parents: ['m0'], files: { a: '1' } }, u2: { parents: ['u1'], files: { a: '2' } } } })
  const beforeRun = (argv: string[]): void => {
    if (argv.includes('move') && checkout.graph) checkout.graph = { ...checkout.graph, refs: { ...checkout.graph.refs, [branch]: 'u2' } }
  }
  const scene = await createScene(on, { beforeRun }, checkout)
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`checkout kept at '${aside}' and branch ${branch} kept; `
    + `deleting branch ${branch} failed: it no longer points at u1`), isError: true })
  expect(await readRevision(scene.world, branch)).toBe('u2')
  expect(scene.checkout.worktrees?.[aside]?.dirty).toEqual({ 'src/new.ts': 'new' })
  expect((await runFlowCommand($, 'report')).text).toContain(`resume: git -C '${aside}' switch -c`)
  expect(listDeletions(scene.world)).toEqual([])
  expect(scene.world.runs.some(run => run.startsWith('gh issue comment'))).toBe(false)
  const steps = outcome.text.split('\n').flatMap(line => /^\d+\. (.*)$/.exec(line)?.slice(1) ?? [])
  expect(steps.at(-1)).toBe(`last, remove the spawn record ${records}/spawn/12.json`)
  for (const step of steps) await finishByHand(scene.world, step)
  expect({ kept: await readRevision(scene.world, `refs/retired/12/${stamp}`), moved: await readRevision(scene.world, `refs/retired/12/${stamp}-moved`),
    branch: await readRevision(scene.world, branch) }).toEqual({ kept: 'u1', moved: 'u2', branch: '' })
})

// contract: a retirement acts first, so a decision post that fails still completes it: the required decision is owed, for the coordinator's tick to post
test('a decision comment that fails is owed, and the retirement completes', async ($, on) => {
  const gh: Options['gh'] = args => args[0] === 'issue' && args[1] === 'comment' ? { exitCode: 1, stderr: 'HTTP 502' } : github(args)
  const scene = await createScene(on, { gh })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'medium' })
  expect(outcome).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(outcome.text).toContain('The delegated decision is owed: Recording it on #12 did not finish')
  const owed = (JSON.parse([...scene.world.files.entries()].find(([path]) => path.startsWith(`${records}/comments/retire-12-`))?.[1] ?? '{}') as { body?: string }).body ?? ''
  expect(owed).toContain('## Delegated decision')
  expect(owed).toContain('### Cost of going back\nmedium')
  expect(owed).not.toContain('### Review')
})

// contract: a moved checkout whose HEAD cannot be detached keeps the branch, names where the checkout is, and stays listed by /flow report
test('a detach that fails keeps the branch and names the moved checkout', async ($, on) => {
  const scene = await createScene(on, { failRun: failing(() => true, `-C ${aside} update-ref`) })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`checkout moved to '${aside}'; checkout kept at '${aside}' and branch ${branch} kept; `
    + 'detaching its HEAD failed'), isError: true })
  expect(outcome.text).toContain(`archive record written.\nResume the work with: git -C '${aside}' switch -c`)
  expect((await runFlowCommand($, 'report')).text).toContain(`reclaim: git worktree remove --force '${aside}'`)
  expect(await readRevision(scene.world, branch)).toBe('u1')
  expect(scene.checkout.worktrees?.[aside]?.dirty).toEqual({ 'src/new.ts': 'new' })
})

// contract: an archive record that cannot be written stops the retirement before the mailbox, records and transcript go, and lists them to remove by hand, the spawn record last
test('an archive record that cannot be written lists what is left to remove', async ($, on) => {
  const scene = await createScene(on, { renameFails: target => /\/retired\/12-\d{8}T\d{6}Z\.json$/.test(target) })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining(`retirement ${stamp} of #12's unit is unfinished (branch ${branch}): no archive record of it was written`), isError: true })
  expect(outcome.text).toContain(`. remove ${transcripts}/${scene.session}.jsonl\n`)
  expect(outcome.text).toContain('writing the archive record failed')
  expect(outcome.text).toContain(`Reclaim its disk with: git worktree remove --force '${aside}'`)
  expect(scene.world.files.has(`${transcripts}/${scene.session}.jsonl`)).toBe(true)
})

test('/flow report lists a retired unit with its resume and reclaim commands', async ($, on) => {
  const { world } = await createScene(on)
  delegate(world, [12])
  await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect((await runFlowCommand($, 'report')).text).toMatch(/Retired +refs\/retired\/12\/\S+ · resume: git -C '\S+' switch -c \S+ · reclaim: git worktree remove --force '/)
})

test('retire_unit is refused outside the delegation scope and outside a coordinator, and changes nothing', async ($, on) => {
  const scene = await createScene(on, { parents: {} })
  delegate(scene.world, [13])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('/flow retire 12'), isError: true })
  scene.world.files.delete(scopeFile('sid'))
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('this coordinator delegates nothing; retiring its unit is the user\'s'), isError: true })
  expect(await isIntact(scene)).toBe(true)
  expect(scene.world.runs.some(run => run.startsWith('gh issue comment'))).toBe(false)
})

test('a unit whose branch has a PR is refused and left in place', async ($, on) => {
  const withPr = await createScene(on, { prs: [{ number: 3, state: 'OPEN', headRefName: branch, headRefOid: 'u1', isCrossRepository: false, closingIssuesReferences: [] }] })
  delegate(withPr.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('has PR'), isError: true })
  expect(await isIntact(withPr)).toBe(true)
})

test('a unit merged into its parent is refused', async ($, on) => {
  const merged = await createScene(on, {}, repository({ refs: { main: 'u1', 'origin/main': 'm0', [branch]: 'u1' }, moved: [branch] }))
  delegate(merged.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('merged into main'), isError: true })
})

// contract: a moved unit branch whose ancestry against another local branch cannot be read is refused, naming the read, and nothing of it is removed
test('a unit whose tip cannot be checked against another branch is refused and left in place', async ($, on) => {
  const scene = await createScene(on, { failRun: argv => argv.includes('--is-ancestor') && argv.at(-2) === 'u1' && argv.at(-1) === 'refs/heads/main'
    ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined }, repository({ moved: [branch] }))
  delegate(scene.world, [12])
  const refused = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(`${branch} cannot be checked against the other branches (whether u1 is in refs/heads/main's history is unreadable: fatal: bad object`)
  expect(refused.text).toContain('so its unit is not retired')
  expect(await isIntact(scene)).toBe(true)
  expect(listDeletions(scene.world)).toEqual([])
  expect(scene.world.runs.some(run => run.startsWith('gh issue comment'))).toBe(false)
})

test('/flow retire previews, then retires on the id it showed, and refuses a stale id', async ($, on) => {
  const scene = await createScene(on)
  const preview = (await runFlowCommand($, 'retire #12')).text ?? ''
  expect(preview).toContain('deletes none of its work')
  expect(preview).toContain(`- transcript ${transcripts}/${scene.session}.jsonl`)
  expect(preview).toContain('Run /flow retire 12 u1 to retire it.')
  expect(await isIntact(scene)).toBe(true)
  expect((await runFlowCommand($, 'retire 12 u2')).text).toContain('/flow retire refused: ')
  expect(await isIntact(scene)).toBe(true)
  expect((await runFlowCommand($, 'retire 12 u1')).text).toContain('Retired #12\'s unit')
  expect(await readRevision(scene.world, branch)).toBe('')
  expect(scene.checkout.worktrees?.[aside]).toBeDefined()
  expect(listDeletions(scene.world)).toEqual([])
  expect(scene.world.runs.some(run => run.startsWith('gh issue comment'))).toBe(false)
})

// contract: a /flow retire preview that cannot be made answers in the shared outcome words and changes nothing
test('/flow retire previews a unit it cannot plan as refused, changing nothing', async ($, on) => {
  const scene = await createScene(on)
  expect((await runFlowCommand($, 'retire #99')).text).toContain('/flow retire refused: ')
  expect(await isIntact(scene)).toBe(true)
})

test('/flow retire from another origin than the prompt is refused', async ($, on) => {
  const scene = await createScene(on)
  expect((await runFlowCommand($, 'retire 12 u1', { kind: 'plugin', name: 'working-agreement' })).text).toContain('is the user\'s')
  expect(await isIntact(scene)).toBe(true)
})

test('a session in the unit\'s own worktree cannot retire it', async ($, on) => {
  const scene = await createScene(on, { cwd: worktree })
  expect((await runFlowCommand($, 'retire 12')).text).toContain('never retires itself')
  expect(await isIntact(scene)).toBe(true)
})

// contract: a coordinator tick that runs between a retirement's steps, the unit's process already ended by the workspace close and its spawn record not yet removed, reports no death to the coordinator
test('a tick between a retirement\'s steps sends the coordinator no dead report', async ($, on) => {
  const unitProcess = { pid: 300, pidStart: '8000' }
  const held: { world?: World } = {}
  const reached = createGate()
  // why: herdr ends the agent first, and the workspace leaves its list only when the close returns.
  const herdrDelayMs = (args: string[]): number => {
    if (args[0] !== 'workspace' || args[1] !== 'close') return 0
    held.world?.files.delete(`/proc/${unitProcess.pid}/stat`)
    reached.open()
    return 1000
  }
  const { world, session } = await createScene(on, { herdrDelayMs })
  held.world = world
  delegate(world, [12])
  seedHostRecord(world, session, JSON.stringify({ ...coordinatorHost, ...unitProcess }))
  world.files.set(`/proc/${unitProcess.pid}/stat`, buildStat(unitProcess.pid, unitProcess.pidStart))
  const retiring = callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  await reached.promise
  await reportStalledUnits(createTestPort(world))
  await world.clock.advance(1000)
  expect(await retiring).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(reports(world).filter(report => report.includes('is dead'))).toEqual([])
})

// contract: a retirement whose host answers its workspace list as JSON without a list closes nothing and removes nothing, even for a session whose process ended
test('a malformed herdr workspace list refuses the retirement, closing and removing nothing', async ($, on) => {
  const scene = await createScene(on, { failRun: argv => argv.join(' ') === 'herdr workspace list' ? { exitCode: 0, stdout: '{"result":{}}' } : undefined })
  delegate(scene.world, [12])
  seedHostRecord(scene.world, scene.session, JSON.stringify({ ...coordinatorHost, pid: 301, pidStart: '8001' }))
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('herdr answered workspace list without a workspace list'), isError: true })
  expect(outcome.text).toContain('nothing was removed')
  expect(await isIntact(scene)).toBe(true)
  expect(scene.world.runs.some(run => run.startsWith('herdr workspace close') || run.includes('refs/retired/'))).toBe(false)
})

// contract: a retirement whose host answers its workspace list after its close as JSON without a list never reads the workspace as gone, removes nothing, keeps its dispatched close, and did not finish, naming its check
test('a malformed herdr workspace list after the close leaves the retirement unfinished before anything is removed', async ($, on) => {
  const closed = { isOn: false }
  const scene = await createScene(on, { failRun: argv => {
    const line = argv.join(' ')
    if (line.startsWith('herdr workspace close')) closed.isOn = true
    return closed.isOn && line === 'herdr workspace list' ? { exitCode: 0, stdout: '{"result":{}}' } : undefined
  } })
  delegate(scene.world, [12])
  const outcome = await settleWhileClockRuns(scene.world, callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }))
  expect(outcome).toEqual({ text: expect.stringContaining('retire_unit did not finish'), isError: true })
  expect(outcome.text).toContain('the unit host\'s list became unreadable while it waited for workspace:w1 to close')
  expect(outcome.text).toContain(`\`herdr workspace list\` and ${records}/spawn/12.json`)
  expect(outcome.text).not.toContain('refused')
  expect(await isIntact(scene)).toBe(true)
  expect(readDispatched(scene.world)).toEqual({ since: expect.any(String), handle: 'workspace:w1', origin: 'retire' })
  expect(scene.world.runs.some(run => run.includes('refs/retired/'))).toBe(false)
})

for (const entries of ['[null]', '[{"workspace_id":"w1","label":"wa-spawn:12"}]']) {
  // contract: a retirement whose host answers a broken workspace entry after its close never reads the workspace as gone, removes nothing, and did not finish, naming its check
  test(`a broken herdr workspace entry after the close leaves the retirement unfinished before anything is removed: ${entries}`, async ($, on) => {
    const closed = { isOn: false }
    const scene = await createScene(on, { failRun: argv => {
      const line = argv.join(' ')
      if (line.startsWith('herdr workspace close')) closed.isOn = true
      return closed.isOn && line === 'herdr workspace list' ? { exitCode: 0, stdout: `{"result":{"workspaces":${entries}}}` } : undefined
    } })
    delegate(scene.world, [12])
    const outcome = await settleWhileClockRuns(scene.world, callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' }))
    expect(outcome).toEqual({ text: expect.stringContaining('retire_unit did not finish'), isError: true })
    expect(outcome.text).toContain('the unit host\'s list became unreadable while it waited for workspace:w1 to close')
    expect(outcome.text).toContain(`\`herdr workspace list\` and ${records}/spawn/12.json`)
    expect(await isIntact(scene)).toBe(true)
  })
}

for (const [cost, isRequired] of [['low', false], ['medium', true]] as const) {
  // contract: a retirement at cost low is routine, its decision marked with a ### Review section naming retire_unit and no label added; at medium or high it is required and adds the label
  test(`a retirement at cost ${cost} posts a ${isRequired ? 'required' : 'routine'} decision`, async ($, on) => {
    const scene = await createScene(on)
    delegate(scene.world, [12])
    expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost })).isError).toBe(false)
    const comment = scene.world.runs.find(run => run.startsWith('gh issue comment 12 --body ## Delegated decision')) ?? ''
    expect(comment).toContain(`### Cost of going back\n${cost}`)
    expect(comment.includes('### Review\nroutine: retire_unit, cost low')).toBe(!isRequired)
    expect(scene.world.runs.some(run => run.startsWith('gh issue edit 12') && run.includes('--add-label delegated-review'))).toBe(isRequired)
  })
}
