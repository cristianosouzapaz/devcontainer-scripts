import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'

import { answerLabels, issueStartFields } from '../support/hierarchy'
import { withHostLock } from '../../hooks/core/host-lock'
import type { HeldLock } from '../../hooks/core/host-lock'
import { reportStalledUnits } from '../../hooks/core/liveness'
import { sendMail } from '../../hooks/core/mailbox'
import { pruneRecords } from '../../hooks/core/pruning'
import { updateSession } from '../../hooks/core/session-records'
import { publishLockPath } from '../../hooks/core/session-publish'
import { reread } from '../../hooks/core/pane-view'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { callModTool, inside, readRevision, runFlowCommand } from '../support/helpers'
import { driveKitGate, mergeThroughGate } from '../support/gates'
import { createHerdr } from '../support/herdr'
import type { HerdrHost, HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { unitSession, mailBox, followEpoch } from '../support/mail'
import { gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess } from '../support/reload'
import { buildScope, common, createTestPort, createWorld, declarationFile, markSpawned, records, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** The fake herdr with the unit session it runs: whether that session runs, set by a start and ended by a close, and whether it never takes its mail. */
interface Host extends HerdrHost { isLive: boolean; isDeaf?: boolean }

/** A world whose herdr holds these workspaces and this unit session. */
interface Scene { world: World; workspaces: HerdrWorkspace[]; host: Host; checkout: Checkout }

/** A cut of the spawn lock at a round trip to its holder: armed, it ends the holder as the n-th ping after arming is asked. */
interface PingCut { isArmed: boolean; at: number; seen: number }

/** The repository's spawn lock file. */
const spawnLock = `${records}/locks/spawn`
const claudeDir = '/claude'
const unitBranch = 'feat/12-redo-the-unit'
const unitWorktree = `/wt/${unitBranch}`
const transcripts = `${claudeDir}/projects/-wt-feat-12-redo-the-unit`
// why: a retirement stamps with the world's clock, which starts at the epoch.
const stamp = '19700101T000000Z'
const archive = `${records}/retired/12-${stamp}.json`
/** The spawn record a successor spawn writes once this process lost the lock. */
const successor = JSON.stringify({ isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'successor' })

/**
 * Answers the spawn's issue read for issue 12, and the comment a retirement posts.
 * @param args - The gh arguments.
 * @returns The answer, or undefined for the world's modelled ones.
 */
const github: Options['gh'] = args => {
  if (args[0] === 'issue' && args[1] === 'comment') return { stdout: 'https://github.com/o/r/issues/12#issuecomment-9\n' }
  const query = args.find(arg => arg.startsWith('query=') && (arg.includes(issueStartFields) || /issue\(number:12\)\{title\}/.test(arg)))
  if (!query) return undefined
  return { stdout: JSON.stringify({ data: { repository: { issue: { state: 'OPEN', title: 'feat(mod): redo the unit',
    ...answerLabels(['ready-for-agent']), parent: null } } } }) }
}

/**
 * Builds main on m0 and issue 12's unit branch one commit past it, checked out in its own worktree.
 * @returns The coordinator's checkout on main.
 */
const repository = (): Checkout => ({
  branch: 'main',
  graph: { commits: { m0: { parents: [], files: {} }, u1: { parents: ['m0'], files: { a: '1' } } },
    refs: { main: 'm0', 'origin/main': 'm0', [unitBranch]: 'u1' }, created: { [unitBranch]: 'main' } },
  worktrees: { '/repo': { branch: 'main' }, [unitWorktree]: { branch: unitBranch } },
})

/**
 * Builds a repository with main alone, where spawn cuts issue 12's branch.
 * @returns The coordinator's checkout on main.
 */
const freshRepository = (): Checkout => ({ branch: 'main', graph: { commits: { m0: { parents: [], files: {} } }, refs: { main: 'm0', 'origin/main': 'm0' } },
  worktrees: { '/repo': { branch: 'main' } } })

/**
 * Acts as a running unit session's mod taking the mail that reached its mailbox.
 * @param files - The world's files.
 */
function takeMail(files: Map<string, string>): void {
  for (const path of [...files.keys()].filter(each => /\/mail\/12_[0-9a-f]{16}\/new\//.test(each))) {
    files.set(path.replace('/new/', '/cur/'), files.get(path) ?? '')
    files.delete(path)
  }
}

/**
 * Tells whether a request file asks the lock's holder to rename its own ticket onto itself: a ping.
 * @param text - The request's text.
 * @returns Whether it is a ping.
 */
const isPing = (text: string | undefined): boolean => {
  const [from, to] = (text ?? '').split('\n')
  return !!from && from === to
}

/**
 * Builds world options that end this process's spawn-lock holder as the cut's n-th ping after arming is asked, before it is served.
 * @param cut - The cut, armed by the test.
 * @param holder - Holds the world once created.
 * @param options - Further options, whose afterWrite still runs.
 * @returns The options.
 */
const cutAtPing = (cut: PingCut, holder: { world?: World }, options: Options = {}): Options => ({ ...options, afterWrite: path => {
  options.afterWrite?.(path)
  const world = holder.world
  if (!cut.isArmed || !world || !path.endsWith('.mv') || !isPing(world.files.get(path))) return
  cut.seen += 1
  if (cut.seen !== cut.at) return
  cut.isArmed = false
  world.hostLocks.kill(spawnLock, 'sid')
} })

/**
 * Creates a coordinator inside herdr that delegates issue 12.
 * @param on - The test's hook registration.
 * @param options - Options replacing the coordinator defaults.
 * @param workspaces - The open workspaces.
 * @param checkout - The repository.
 * @param seed - The unit session and herdr's faults.
 * @returns The scene.
 */
async function createScene(on: On, options: Options = {}, workspaces: HerdrWorkspace[] = [], checkout = freshRepository(),
  seed: Omit<Host, 'workspaces'> = { isLive: false }): Promise<Scene> {
  const holder: { world?: World } = {}
  // why: the session's initial prompt is its first turn, which takes the mail it names.
  const host: Host = { ...seed, workspaces, checkout, onPrompt: () => { if (!host.isDeaf && holder.world) takeMail(holder.world.files) } }
  const server = createHerdr(host)
  const herdrReply: Options['herdrReply'] = args => {
    const reply = server(args)
    if (args[0] === 'agent' && args[1] === 'start') host.isLive = true
    if (args[0] === 'workspace' && args[1] === 'close') host.isLive = false
    return reply
  }
  const world = createWorld(on, checkout, { session: coordinator, herdrEnv: { ...inside, CLAUDE_CONFIG_DIR: claudeDir }, herdrReply, gh: github,
    beforeRun: () => { if (host.isLive && !host.isDeaf && holder.world) takeMail(holder.world.files) }, ...options })
  holder.world = world
  await world.ready
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  return { world, workspaces, host, checkout }
}

/**
 * Creates the scene of issue 12's spawned unit, running in its workspace: its mirror, declaration, spawn record and transcript.
 * @param on - The test's hook registration.
 * @param options - Options replacing the coordinator defaults.
 * @returns The scene and the unit's session id.
 */
async function createSpawnedScene(on: On, options: Options = {}): Promise<Scene & { session: string }> {
  const scene = await createScene(on, options, [{ id: 'w1', label: 'wa-spawn:12', path: unitWorktree, agent: { status: 'idle', name: 'issue-12' } }], repository(), { isLive: true })
  const { world } = scene
  const session = await deriveSessionId(common, 12)
  const identity = { branch: unitBranch, issues: [12] }
  world.files.set(`${records}/s/${session}.json`, JSON.stringify({ ...world.sessions.get('sid'), role: undefined, sessionId: session, info: {},
    unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [] }] }))
  world.files.set(await declarationFile(identity), JSON.stringify({ v: 1, identity, flow: 'small-feature' }))
  markSpawned(world, [12], session)
  world.files.set(`${transcripts}/${session}.jsonl`, '{}\n')
  world.files.set(`${mailBox(12)}/cur/a1.1.json`, '{}')
  return { ...scene, session }
}

/**
 * Ends this process's spawn-lock holder, as a kill would, and has a successor spawn write issue 12's spawn record.
 * @param world - The world.
 */
function loseLockToSuccessor(world: World): void {
  expect(world.hostLocks.kill(spawnLock, 'sid')).toBe(true)
  world.files.set(`${records}/spawn/12.json`, successor)
}

/**
 * Lists the herdr commands a world ran, as text.
 * @param world - The world.
 * @param prefix - The leading words kept.
 * @returns The matching command lines.
 */
const herdrRuns = (world: World, prefix: string): string[] => world.herdrCalls.map(call => call.argv.join(' ')).filter(line => line.startsWith(`herdr ${prefix}`))

/**
 * Lists the files in a unit's mailbox directory.
 * @param world - The world.
 * @param box - The directory.
 * @returns Their paths.
 */
const listBox = (world: World, box: 'new' | 'cur'): string[] => [...world.files.keys()].filter(path => path.startsWith(`${followEpoch(world, mailBox(12))}/${box}/`))

/**
 * Lists every set-aside copy a fenced removal leaves under a directory.
 * @param world - The world.
 * @param directory - The directory.
 * @returns The asides' paths, and the files under aside directories.
 */
const listAsides = (world: World, directory: string): string[] => [...world.files.keys()].filter(path => path.startsWith(`${directory}/`) && path.includes('/.tmp-'))

/**
 * Reads the mirror publish's rows of a pane.
 * @param world - The world.
 * @param key - The row's key.
 * @returns The rows' values.
 */
const readRows = (world: World, key: string): string[] => (world.views.at(-1)?.notes ?? []).filter(note => note.key === key).map(note => note.value)

/**
 * Builds a unit session's world: issue 12 spawned under its session, which this chat is.
 * @param on - The test's hook registration.
 * @param options - The options the world reads, which the test may change later.
 * @returns The world.
 */
function arrangeUnit(on: On, options: Options = {}): World {
  // why: the world reads the options the caller holds, so one it changes later, as a fault it arms, reaches the world.
  const world = createWorld(on, { branch: 'main' }, Object.assign(options, { session: coordinator, herdrEnv: inside, herdrReply: () => '{}' }))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  return world
}

// group: Spawn lock: fenced files
// contract: a start message whose spawn lock is lost before its link lands in no mailbox, and the spawn starts no session
test('a start message whose lock is lost before the link is never delivered', async ($, on) => {
  const fault = { isArmed: true }
  const scene = await createScene(on, { afterWrite: path => {
    if (!fault.isArmed || !/\/mail\/12_[0-9a-f]{16}\/tmp\//.test(path)) return
    fault.isArmed = false
    expect(scene.world.hostLocks.kill(spawnLock, 'sid')).toBe(true)
  } })
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect([...listBox(scene.world, 'new'), ...listBox(scene.world, 'cur')]).toEqual([])
  expect(herdrRuns(scene.world, 'agent start')).toEqual([])
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toMatch(/^\[working-agreement\] spawn stopped: #12's start assignment .* could not be written \(this process lost the spawn lock before message [0-9a-f-]+ was written, so it was not sent\)/)
})

// contract: a start message whose holder linked it and ended before answering did not finish, naming the mailbox as the check, and starts no session
test('a start message whose link is never answered did not finish, naming the mailbox', async ($, on) => {
  const fault = { isArmed: true }
  const scene = await createScene(on, { afterWrite: path => {
    if (!fault.isArmed || !/\/mail\/12_[0-9a-f]{16}\/new\//.test(path)) return
    fault.isArmed = false
    expect(scene.world.hostLocks.kill(spawnLock, 'sid')).toBe(true)
  } })
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(listBox(scene.world, 'new')).toHaveLength(1)
  expect(herdrRuns(scene.world, 'agent start')).toEqual([])
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toMatch(/^\[working-agreement\] spawn did not finish \(#12's start assignment \(message [0-9a-f-]+\) was being written to its mailbox when it failed: .*whether it was written is unknown/)
  expect(outcome.text).toContain(followEpoch(scene.world, mailBox(12)))
})

// contract: a failed start's restore of a spawn record that did not exist, once the lock is lost, never removes the record a successor wrote meanwhile
test('a restore after a lost lock leaves a successor\'s spawn record unchanged', async ($, on) => {
  const holder: { world?: World } = {}
  const fault = { isDeleted: false, isListed: false }
  const host: Omit<Host, 'workspaces'> = { isLive: false, isOpenRefused: true }
  const scene = await createScene(on, {
    // why: the record is gone by the start, as one another process removed would be, so the restore removes it.
    afterWrite: path => {
      if (fault.isDeleted || !/\/mail\/12_[0-9a-f]{16}\/tmp\//.test(path) || !holder.world) return
      fault.isDeleted = true
      holder.world.files.delete(`${records}/spawn/12.json`)
    },
    beforeHerdr: () => {
      const world = holder.world
      if (!world || fault.isListed || !herdrRuns(world, 'worktree').length) return
      fault.isListed = true
      loseLockToSuccessor(world)
    },
  }, [], freshRepository(), host)
  holder.world = scene.world
  await callModTool($, 'spawn', { number: 12 })
  expect(fault.isListed).toBe(true)
  expect(scene.world.files.get(`${records}/spawn/12.json`)).toBe(successor)
})

// contract: a retirement that loses the spawn lock after its session close, before that close is confirmed, writes no retiring mark, moves no checkout, writes no archive and removes nothing, and did not finish, saying the close is unconfirmed
test('a retirement that loses the lock after its close changes nothing more and names the close unconfirmed', async ($, on) => {
  // why: the lock is lost at herdr's first call after the close, once the round trip after the close was answered.
  const after = { isClosed: false }
  const holder: { world?: World } = {}
  const scene = await createSpawnedScene(on, { beforeHerdr: () => {
    if (!after.isClosed || !holder.world) return
    after.isClosed = false
    loseLockToSuccessor(holder.world)
  } })
  const { world, session } = scene
  holder.world = world
  scene.host.onClose = () => { after.isClosed = true }
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(successor)
  expect(world.files.has(`${transcripts}/${session}.jsonl`)).toBe(true)
  expect(world.files.has(`${records}/s/${session}.json`)).toBe(true)
  expect(listBox(world, 'cur')).toHaveLength(1)
  expect(scene.checkout.worktrees?.[unitWorktree]).toEqual({ branch: unitBranch })
  expect(world.files.has(archive)).toBe(false)
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('retire_unit did not finish (#12\'s workspace close is unconfirmed: this process lost the spawn lock while w1\'s close was confirmed')
  expect(outcome.text).toContain('its checkout, branch and records are untouched')
})

// contract: a retirement that loses the spawn lock during its removals leaves every path not yet moved in place under its own name, the marked spawn record included, and names what was moved and what is left, the spawn record last
test('a retirement that loses the lock during its removals names what it moved and what it left', async ($, on) => {
  const holder: { world?: World } = {}
  const fault = { isArmed: true }
  const scene = await createSpawnedScene(on, { renameFails: target => {
    if (fault.isArmed && target.startsWith(`${records}/u/.tmp-`) && holder.world) {
      fault.isArmed = false
      holder.world.hostLocks.kill(spawnLock, 'sid')
    }
    return false
  } })
  const { world, session } = scene
  holder.world = world
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(world.files.has(`${records}/s/${session}.json`)).toBe(true)
  expect(world.files.has(`${transcripts}/${session}.jsonl`)).toBe(true)
  expect(outcome.isError).toBe(true)
  expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual(expect.objectContaining({ retiring: stamp, retiringBranch: unitBranch }))
  expect(outcome.text).toMatch(new RegExp(`this process lost the spawn lock while ${records}/u/\\w+\\.json was moved, so whether it is still in place is unknown`))
  expect(outcome.text).toContain(`it moved or removed '${followEpoch(world, mailBox(12))}/new' '${followEpoch(world, mailBox(12))}/cur'`)
  expect(outcome.text).toContain(`. Finish it by hand, in this order, the spawn record last:\n`)
  expect(outcome.text).toMatch(new RegExp(`\\d\\. remove ${records}/s/${session}\\.json\\n(?:.*\\n)*\\d\\. last, remove the spawn record ${records}/spawn/12\\.json\\): it may have done part of its work; `))
})

// contract: a retirement whose archive record's rename is never answered does not finish, saying whether that record was written is unknown, never that writing it failed
test('an unanswered archive rename leaves the retirement unfinished, its state unknown', async ($, on) => {
  const holder: { world?: World } = {}
  const scene = await createSpawnedScene(on, { renameFails: target => {
    if (target === archive && holder.world) holder.world.hostLocks.kill(spawnLock, 'sid')
    return false
  } })
  holder.world = scene.world
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('retire_unit did not finish (')
  expect(outcome.text).not.toContain('retire_unit stopped')
  expect(outcome.text).toContain(`whether the archive record ${archive} was written is unknown`)
  expect(outcome.text).toContain(`whether ${archive} exists`)
  expect(outcome.text).not.toContain('writing the archive record failed')
  expect(scene.world.files.has(`${records}/spawn/12.json`)).toBe(true)
  expect(await readRevision(scene.world, unitBranch)).not.toBe('')
  expect(scene.world.runs.filter(run => /update-ref (?:--no-deref HEAD|-d )/.test(run))).toEqual([])
})

// contract: a record a retirement planned to remove that is already gone when its turn comes counts as removed, and the retirement completes
test('a record gone before its removal counts as removed', async ($, on) => {
  const holder: { world?: World } = {}
  const scene = await createSpawnedScene(on)
  const { world, session } = scene
  holder.world = world
  world.files.set(`${records}/stalls/12.json`, '{}')
  // why: the tick's liveness sweep clears a stall record without the spawn lock, so it may go between the plan and the removal.
  scene.host.onClose = () => { holder.world?.files.delete(`${records}/stalls/12.json`) }
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(world.files.has(`${transcripts}/${session}.jsonl`)).toBe(false)
  expect(world.files.has(`${records}/s/${session}.json`)).toBe(false)
})

// group: Rename-aside removal
// contract: each path a retirement removes is renamed aside to a name of its own, and every aside is gone once the retirement succeeds
test('a retirement sets each removal aside under a unique name and leaves no aside', async ($, on) => {
  const targets: string[] = []
  const scene = await createSpawnedScene(on, { renameFails: target => { targets.push(target); return false } })
  const { world } = scene
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  const asides = targets.filter(target => target.includes('/.tmp-') && !target.startsWith(`${records}/retired/`))
  expect(asides.length).toBeGreaterThan(2)
  expect(new Set(asides).size).toBe(asides.length)
  expect([...listAsides(world, records), ...listAsides(world, claudeDir)]).toEqual([])
})

// contract: a retirement whose removal of a set-aside copy fails names each copy left, and no reader takes one: plan, a fresh spawn, a mailbox address lookup and the next retirement's plan
test('a leftover aside is named and no reader takes it', async ($, on) => {
  const scene = await createSpawnedScene(on, { failRun: argv => argv[0] === 'rm' && argv[1] === '-rf' && argv[3]?.includes('/.tmp-') ? { exitCode: 1, stderr: 'busy' } : undefined })
  const { world } = scene
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(false)
  const left = [...new Set([...listAsides(world, records), ...listAsides(world, claudeDir)]
    .map(path => /^(.*\/\.tmp-[^/]+)/.exec(path)?.[1] ?? path))]
  expect(left.length).toBeGreaterThan(2)
  for (const aside of left) expect(outcome.text).toContain(aside)
  const planned = (await callModTool($, 'plan')).text.split('\n').find(line => line.startsWith('#12 ')) ?? ''
  expect(planned).toContain('can start now')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(false)
  expect(herdrRuns(world, 'agent start issue-12').at(-1)).toContain('--session-id')
  expect(listBox(world, 'cur').length + listBox(world, 'new').length).toBe(1)
  await reportStalledUnits(createTestPort(world))
  expect([...world.files.entries()].filter(([path, text]) => path.startsWith(`${records}/mail/`) && text.includes('/.tmp-'))).toEqual([])
  const preview = (await runFlowCommand($, 'retire 12')).text ?? ''
  expect(preview).toContain('Retiring #12\'s unit')
  for (const aside of left) expect(preview).not.toContain(aside)
})

// contract: a leftover file aside in a swept record bucket is removed by the prune once it has expired
test('the prune removes an expired leftover aside', async ($, on) => {
  const scene = await createSpawnedScene(on, { failRun: argv => argv[0] === 'rm' && argv[1] === '-rf' && argv[3]?.includes('/spawn/.tmp-') ? { exitCode: 1, stderr: 'busy' } : undefined })
  const { world } = scene
  await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(listAsides(world, `${records}/spawn`)).toHaveLength(1)
  await world.clock.advance(7 * 24 * 3600 * 1000)
  await pruneRecords(createTestPort(world))
  expect(listAsides(world, `${records}/spawn`)).toEqual([])
})

// group: Serialized holder requests
// contract: (pin, not a red: no send was fenced before) mail another sender sends while a spawn hold is open and lost is delivered unfenced, and the spawn's own outcome is unchanged by it
test('a send without a fence is delivered while a spawn hold is lost', async ($, on) => {
  const holder: { world?: World } = {}
  const sent: { id?: string; error?: string } = {}
  const cut = { isKilled: false }
  const scene = await createScene(on, { beforeHerdr: () => {
    const world = holder.world
    if (!world || cut.isKilled || !herdrRuns(world, 'agent start').length) return
    cut.isKilled = world.hostLocks.kill(spawnLock, 'sid')
  } }, [], freshRepository(), { isLive: false, start: 'slow', isDeaf: true })
  holder.world = scene.world
  const spawning = callModTool($, 'spawn', { number: 12 })
  await scene.world.clock.settle()
  expect(cut.isKilled).toBe(true)
  const report = await sendMail(createTestPort(scene.world), { kind: 'inform', to: 'user', issue: 12, body: 'stall report', author: 'mod' })
  if (report.isOk) sent.id = report.value
  else sent.error = report.error
  expect(sent).toEqual({ id: expect.any(String) })
  await scene.world.clock.advance(121000)
  const outcome = await spawning
  // why: a lost hold with no send beside it ends this same way: the send changes nothing of the spawn's outcome.
  expect(outcome.text).toMatch(/^\[working-agreement\] spawn did not finish \(#12's session start was under way when it failed: this process lost the spawn lock while #12's session start ran/)
})

// contract: two requests made at once on one hold each get their own answer, and once the holder ended before serving them neither is done
test('two requests on one hold each get their own answer, and neither once the holder ended', async (_$, on) => {
  const lock = `${records}/locks/probe`
  const cut = { isArmed: false }
  const holder: { world?: World } = {}
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, afterWrite: path => {
    if (!cut.isArmed || !path.endsWith('.mv') || !holder.world) return
    cut.isArmed = false
    holder.world.hostLocks.kill(lock, 'sid')
  } })
  holder.world = world
  await world.ready
  for (const name of ['a', 'b', 'c', 'd']) world.files.set(`${records}/${name}`, name)
  const failure = (error: unknown): string => error instanceof Error ? error.constructor.name : 'thrown'
  const outcome = await withHostLock(createTestPort(world), lock, 'sid', async (held: HeldLock) => {
    const both = await Promise.all([held.rename(`${records}/a`, `${records}/a2`).then(() => 'renamed'), held.link(`${records}/b`, `${records}/b2`).then(String)])
    cut.isArmed = true
    const after = await Promise.all([held.rename(`${records}/c`, `${records}/c2`).then(() => 'renamed', failure), held.link(`${records}/d`, `${records}/d2`).then(String, failure)])
    return { both, after, pinged: await held.ping() }
  }, { renames: true })
  expect(outcome).toEqual({ kind: 'done', value: { both: ['renamed', 'true'], after: ['LostLockError', 'LostLockError'], pinged: false } })
  expect(['a2', 'b2', 'c', 'd', 'c2', 'd2'].map(name => world.files.has(`${records}/${name}`))).toEqual([true, true, true, true, false, false])
})

// group: Spawn lock: proven host effects
// contract: a spawn whose round trip before the host start goes unanswered starts no session and is refused, having changed nothing
test('a spawn that loses its lock before its first round trip starts nothing and is refused', async ($, on) => {
  const holder: { world?: World } = {}
  const cut: PingCut = { isArmed: false, at: 1, seen: 0 }
  const scene = await createScene(on, cutAtPing(cut, holder))
  holder.world = scene.world
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  for (const workspace of scene.workspaces.splice(0)) expect(workspace.label).toBe('wa-spawn:12')
  scene.host.isLive = false
  // why: the unit answered its assignment, so a resume writes no message ahead of the start.
  const record = JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}') as Record<string, unknown>
  scene.world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...record, assignClosed: String(record.assignId) }))
  cut.isArmed = true
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(herdrRuns(scene.world, 'agent start')).toHaveLength(1)
  expect(outcome).toEqual({ text: expect.stringMatching(/^\[working-agreement\] spawn refused: #12's session was not started: this process lost the spawn lock/), isError: true })
})

// contract: a spawn whose holder stalls at the round trip before the host start, alive but never answering, starts no session and is refused as having lost the lock once that round trip's deadline passes
test('a spawn whose holder stalls before its host start starts nothing and is refused', async ($, on) => {
  const holder: { world?: World } = {}
  const stall = { isArmed: false }
  const scene = await createScene(on, { afterWrite: path => {
    const world = holder.world
    if (!stall.isArmed || !world || !path.endsWith('.mv') || !isPing(world.files.get(path))) return
    stall.isArmed = false
    const own = world.hostLocks.holders.filter(each => each.lock === spawnLock).at(-1)
    if (own) own.controls.isTaking = false
  } })
  holder.world = scene.world
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  for (const workspace of scene.workspaces.splice(0)) expect(workspace.label).toBe('wa-spawn:12')
  scene.host.isLive = false
  const record = JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}') as Record<string, unknown>
  scene.world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...record, assignClosed: String(record.assignId) }))
  stall.isArmed = true
  const settled: { outcome?: Awaited<ReturnType<typeof callModTool>> } = {}
  void callModTool($, 'spawn', { number: 12 }).then(outcome => { settled.outcome = outcome })
  await scene.world.clock.advance(15000)
  await scene.world.clock.settle()
  expect(herdrRuns(scene.world, 'agent start')).toHaveLength(1)
  expect(settled.outcome).toEqual({ text: expect.stringMatching(/^\[working-agreement\] spawn refused: #12's session was not started: this process lost the spawn lock/), isError: true })
})

// contract: a spawn whose holder ends between the round trips around its agent start did not finish, naming the start and its check, never not started
test('a spawn whose holder ends while its agent start runs did not finish', async ($, on) => {
  const scene = await createScene(on)
  scene.host.onStart = () => { scene.world.hostLocks.kill(spawnLock, 'sid') }
  const outcome = await callModTool($, 'spawn', { number: 12 })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('spawn did not finish (#12\'s session start was under way when it failed: this process lost the spawn lock while #12\'s session start ran')
  expect(outcome.text).toContain('unit_read 12 and plan')
  expect(outcome.text).not.toContain('not started')
})

// contract: a start herdr answers with timeout, both round trips answered and no ack, did not finish, naming the start, never stopped after it started
test('a timed-out start with no ack did not finish, naming the start', async ($, on) => {
  const scene = await createScene(on, {}, [], freshRepository(), { isLive: false, start: 'slow', isDeaf: true })
  const spawning = callModTool($, 'spawn', { number: 12 })
  await scene.world.clock.advance(121000)
  const outcome = await spawning
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('spawn did not finish (#12\'s session start was under way when it failed: #12 did not acknowledge its start assignment')
  expect(outcome.text).not.toContain('started #12\'s session')
  expect(herdrRuns(scene.world, 'agent start')).toHaveLength(1)
})

for (const [name, code, command] of [['agent_not_ready close', 'not-ready', 'workspace close'], ['rename after a timeout', 'slow', 'agent rename']] as const) {
  // contract: spawn's close of a session stuck on agent_not_ready, and its rename after a timeout, are never asked of herdr once the lock is lost before their first round trip
  test(`the ${name} is not run once the lock is lost before it`, async ($, on) => {
    const holder: { world?: World } = {}
    const cut: PingCut = { isArmed: false, at: 2, seen: 0 }
    const scene = await createScene(on, cutAtPing(cut, holder), [], freshRepository(), { isLive: false, start: code, isDeaf: true })
    holder.world = scene.world
    // why: armed at the start, the first ping is the one after it, and the second the one before the next host effect.
    scene.host.onStart = () => { cut.isArmed = true }
    const outcome = await callModTool($, 'spawn', { number: 12 })
    expect(outcome.isError).toBe(true)
    expect(herdrRuns(scene.world, command)).toEqual([])
  })
}

// contract: an escalation whose round trip before its close goes unanswered sends no close, keeps the dispatched close it recorded first and nothing else, and fails
test('an escalation that loses the lock before its close sends none and keeps its dispatched close', async ($, on) => {
  const holder: { world?: World } = {}
  const cut: PingCut = { isArmed: false, at: 1, seen: 0 }
  const scene = await createScene(on, cutAtPing(cut, holder))
  holder.world = scene.world
  expect((await callModTool($, 'spawn', { number: 12, model: 'haiku', effort: 'low', reason: 'a typo fix' })).isError).toBe(false)
  const before = scene.world.files.get(`${records}/spawn/12.json`)
  cut.isArmed = true
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'stuck' })
  expect(herdrRuns(scene.world, 'workspace close')).toEqual([])
  expect(JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual({ ...JSON.parse(before ?? '{}'),
    closeDispatched: { since: expect.any(String), workspaceId: expect.any(String), origin: 'escalate' } })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('this process lost the spawn lock before `herdr workspace close')
})

// contract: a retirement whose holder ends between the round trips around its checkout's move did not finish, naming both paths; no branch is deleted and nothing is removed
test('a retirement whose holder ends while its checkout moves names both paths as unknown', async ($, on) => {
  const holder: { world?: World } = {}
  const scene = await createSpawnedScene(on, { beforeRun: argv => {
    if (argv[0] === 'git' && argv.includes('move') && holder.world) holder.world.hostLocks.kill(spawnLock, 'sid')
  } })
  const { world, session } = scene
  holder.world = world
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('retire_unit did not finish')
  expect(outcome.text).toContain(unitWorktree)
  expect(outcome.text).toContain(`${unitWorktree}.retired-${stamp}`)
  expect(world.files.has(`${records}/spawn/12.json`)).toBe(true)
  expect(world.files.has(`${transcripts}/${session}.jsonl`)).toBe(true)
  expect(world.runs.filter(run => run.includes(`update-ref -d refs/heads/${unitBranch}`))).toEqual([])
})

// contract: merge_child's unit close that loses the spawn lock before its dispatched close is recorded closes nothing, keeps the integration and names the close as not done
test('a unit close that loses the lock before its close closes nothing and keeps the integration', async ($, on) => {
  const host: HerdrHost = { workspaces: [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }] }
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, herdrEnv: inside, herdrReply: createHerdr(host) })
  await seedDelegatedChild(world)
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child' }))
  makeUnitBoxes(world, 2)
  const fault = { isArmed: false }
  host.onWait = () => {
    if (!fault.isArmed) return
    fault.isArmed = false
    expect(world.hostLocks.kill(spawnLock, 'sid')).toBe(true)
  }
  // why: the fault is armed for the recall's close alone, after the gate ran, so the gate's own tick never meets it.
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  await driveKitGate($, world)
  fault.isArmed = true
  const merged = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain(`#2's session is not closed: its dispatched close could not be recorded (the lock over ${records}/spawn/2.json was lost before its rename`)
})

// contract: merge_child's unit close whose holder ends between the round trips around its workspace close says whether the session was closed is unknown, with its check, and keeps the integration
test('a unit close whose holder ends while it closes says its close is unknown and keeps the integration', async ($, on) => {
  const host: HerdrHost = { workspaces: [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }] }
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, herdrEnv: inside, herdrReply: createHerdr(host) })
  await seedDelegatedChild(world)
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child' }))
  makeUnitBoxes(world, 2)
  host.onClose = () => { world.hostLocks.kill(spawnLock, 'sid') }
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.isError).toBe(false)
  expect(merged.text).toContain('Whether #2\'s session was closed is unknown')
  expect(merged.text).toContain('check unit_read 2 and `herdr workspace list`')
})

// contract: a request whose write failed may have reached the holder, so it is unknown, worded as a write that could not be confirmed, and a write that landed is served; every later request of that hold is refused as never submitted, writes nothing and changes nothing, never answered by another's reply
test('a request whose write throws is unknown and the next one is refused as never submitted', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await world.ready
  const lock = `${records}/locks/probe`
  for (const name of ['a', 'b']) world.files.set(`${records}/${name}`, name)
  const base = createTestPort(world)
  const cut = { isArmed: true, writes: 0 }
  const port = { ...base, files: { ...base.files, write: async (path: string, text: string) => {
    if (path.endsWith('.mv')) cut.writes += 1
    await base.files.write(path, text)
    if (cut.isArmed && path.endsWith('.mv')) { cut.isArmed = false; throw new Error('the write was cut') }
  } } }
  const failure = (error: unknown): string => error instanceof Error ? error.constructor.name : 'thrown'
  const messages: string[] = []
  const noted = (error: unknown): string => { messages.push(error instanceof Error ? error.message : ''); return failure(error) }
  const outcome = await withHostLock(port, lock, 'sid', async (held: HeldLock) => [
    await held.rename(`${records}/a`, `${records}/a2`).then(() => 'renamed', noted),
    await held.rename(`${records}/b`, `${records}/b2`).then(() => 'renamed', noted),
  ], { renames: true })
  expect(outcome).toEqual({ kind: 'done', value: ['UnansweredRenameError', 'Error'] })
  expect(messages[0]).toMatch(/^the request write for the rename of .*\/a2 could not be confirmed \(the write was cut\), so whether it was written is unknown$/)
  expect(messages[1]).toMatch(/^the rename of .*\/b2 was never submitted to the lock holder, since an earlier request write of this hold could not be confirmed, so it changed nothing$/)
  expect(cut.writes).toBe(1)
  expect([world.files.has(`${records}/a`), world.files.get(`${records}/a2`)]).toEqual([false, 'a'])
  expect([world.files.get(`${records}/b`), world.files.has(`${records}/b2`)]).toEqual(['b', false])
})

// contract: a failed start's restore that sets the spawn record aside but cannot delete that copy names the copy in its outcome
test('a restore whose set-aside copy is left names it', async ($, on) => {
  const holder: { world?: World } = {}
  const fault = { isDeleted: false }
  const scene = await createScene(on, {
    afterWrite: path => {
      if (fault.isDeleted || !/\/mail\/12_[0-9a-f]{16}\/tmp\//.test(path) || !holder.world) return
      fault.isDeleted = true
      holder.world.files.delete(`${records}/spawn/12.json`)
    },
    failRun: argv => argv[0] === 'rm' && argv[1] === '-rf' && argv[3]?.startsWith(`${records}/spawn/.tmp-`) ? { exitCode: 1, stderr: 'busy' } : undefined,
  }, [], freshRepository(), { isLive: false, isOpenRefused: true })
  holder.world = scene.world
  const outcome = await callModTool($, 'spawn', { number: 12 })
  const left = listAsides(scene.world, `${records}/spawn`)
  expect(left).toHaveLength(1)
  expect(outcome.text).toContain(left[0] ?? 'no aside')
})

// group: Publish fence
// contract: a publish whose lock holder ends as its rename is asked renames nothing, as only the holder renames
test('a publish whose lock is lost as its rename is asked renames nothing', async (_$, on) => {
  const world = arrangeUnit(on)
  const path = `${records}/s/${unitSession}.json`
  const lock = publishLockPath(common, unitSession)
  const cut = { isArmed: false }
  const base = createModuleHarness(world).port
  const loseLock = (): void => {
    cut.isArmed = false
    world.hostLocks.kill(lock, `${unitSession}/publish`)
  }
  const harness = createModuleHarness(world, {
    processes: { ...base.processes, run: async (argv, options) => {
      if (cut.isArmed && argv[0] === 'mv' && argv.at(-1) === path) loseLock()
      return base.processes.run(argv, options)
    } },
    files: { ...world.boundaries.files, write: async (file, text) => {
      if (cut.isArmed && file.endsWith('.mv')) loseLock()
      await world.boundaries.files.write(file, text)
    } },
  })
  await newProcess(harness)
  const before = world.files.get(path)
  cut.isArmed = true
  await updateSession(harness.port, session => ({ ...session, isLong: true }))
  expect(world.files.get(path)).toBe(before)
})

// contract: a publish whose lock holder renamed the record and ended before answering is shown with the record's state unknown, naming it, never as nothing written
test('a publish whose rename was never answered is shown unknown, not as nothing written', async (_$, on) => {
  const options: Options = {}
  const world = arrangeUnit(on, options)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const path = `${records}/s/${unitSession}.json`
  const cut = { isArmed: true }
  // why: the holder ends right after this rename, before it answers; every lock this session waits on is cut, as the hold names its own.
  options.renameFails = target => {
    if (cut.isArmed && target === path) {
      cut.isArmed = false
      for (const lock of world.hostLocks.queues.keys()) world.hostLocks.kill(lock, unitSession)
    }
    return false
  }
  await updateSession(harness.port, session => ({ ...session, isLong: true }))
  await reread(harness.port, true)
  expect(readRows(world, 'Process').filter(each => each.includes(path))).toEqual([expect.stringContaining('was written is unknown: inspect it')])
})

// contract: a lifecycle call whose spawn-lock holder is killed as the hold writes the lifecycle token is refused with the caller's own nothing-changed tail, and herdr is asked nothing after it
test('a hold whose holder is killed at the token write refuses retire_unit and asks herdr nothing', async ($, on) => {
  const fault = { isArmed: true, herdrCalls: 0 }
  const holder: { world?: World } = {}
  const scene = await createSpawnedScene(on, { afterWrite: path => {
    if (!fault.isArmed || !holder.world || !path.startsWith(`${records}/locks/.tmp-`)) return
    fault.isArmed = false
    fault.herdrCalls = holder.world.herdrCalls.length
    expect(holder.world.hostLocks.kill(spawnLock, 'sid')).toBe(true)
  } })
  holder.world = scene.world
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(fault.isArmed).toBe(false)
  expect(outcome).toMatchObject({ isError: true, text: expect.stringMatching(/lifecycle token could not be written .*; nothing was removed$/) })
  expect(scene.world.herdrCalls.slice(fault.herdrCalls)).toEqual([])
})
