import { expect } from 'claude-code/testing'
import { awaitSpawnWaiter, callModTool, holdSpawnLock, releaseSpawnLock } from '../support/helpers'
import { test } from '../support/kit'
import { records, root, scopeFile } from '../support/world'
import type { World } from '../support/world'
import { herdrRuns, listFailsAfterLevelWrite, readCoordinatorBox, readSpawnRecord, runTick, spawnCheap, spawnLockFile, unitArgvs } from '../support/spawn'

/** The unit's spawn record. */
const record = `${records}/spawn/12.json`

/**
 * Lists the texts the user's mailbox holds.
 * @param world - The world.
 * @returns Each message's body.
 */
const readUserBox = (world: World): string[] => [...world.files.entries()].filter(([path]) => path.startsWith(`${records}/mail/user/new/`))
  .map(([, text]) => String((JSON.parse(text) as { body?: unknown }).body))

/**
 * Counts the escalation failure notices the coordinator's mailbox holds about issue 12's closed session.
 * @param world - The world.
 * @returns How many it holds.
 */
const countNotices = (world: World): number => readCoordinatorBox(world)
  .filter(mail => String((mail as { body?: unknown }).body).includes('but its session was closed')).length

/**
 * Tells whether a staged spawn-record write carries a key, as the write about to be renamed into place does.
 * @param world - The world.
 * @param key - The key, such as `escalationUndelivered`.
 * @returns Whether a staged copy of the spawn record holds it.
 */
const isStaging = (world: World, key: string): boolean => [...world.files.entries()]
  .some(([path, text]) => path.startsWith(`${records}/spawn/.tmp-`) && text.includes(`"${key}"`))

// contract: escalate_unit on an idle unit whose level write goes unanswered did not finish, says whether its level was recorded is unknown naming the spawn record, and starts no agent
test('an escalation whose level write goes unanswered did not finish and starts nothing', async ($, on) => {
  const fault = { isArmed: false, renames: 0 }
  // why: the record's first two renames are the close's write-ahead and its clear, so the third is the level write.
  const { world } = await spawnCheap($, on, undefined, { renameFails: target => {
    if (!fault.isArmed || target !== record || ++fault.renames < 3) return false
    fault.isArmed = false
    world.hostLocks.kill(spawnLockFile, 'sid')
    return false
  } })
  fault.isArmed = true
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(outcome.text).toContain('escalate_unit did not finish')
  expect(outcome.text).toContain('whether its escalated level was recorded is unknown')
  expect(outcome.text).toContain(record)
  expect(unitArgvs(world)).toHaveLength(1)
})

/**
 * Makes the locked read of the spawn record fail: every read of it while the spawn lock is held, as a disk fault under the lock would.
 * @param fault - Whether the fault is armed.
 * @param box - Holds the world once it exists.
 * @param box.world - The world.
 * @returns The read fault.
 */
const failLockedRead = (fault: { isArmed: boolean }, box: { world?: World }) => (path: string): boolean =>
  fault.isArmed && path === record && (box.world?.hostLocks.queues.get(spawnLockFile)?.some(ticket => ticket.isLocked) ?? false)

for (const [name, configModel, expected] of [
  ['written', 'opus', 'escalate_unit stopped: '],
  ['unchanged', 'default', 'escalate_unit refused: '],
] as const) {
  // contract: escalate_unit whose locked spawn-record read fails after it published a changed escalation target stops naming the publication and the scope file; with the target unchanged, it is refused
  test(`a locked read failure after a ${name} publication answers ${expected.trim()}`, async ($, on) => {
    const fault = { isArmed: false }
    const model = { value: 'default' }
    const box: { world?: World } = {}
    const { world } = await spawnCheap($, on, undefined, { configModel: () => model.value, failRead: failLockedRead(fault, box) })
    box.world = world
    model.value = configModel
    fault.isArmed = true
    const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
    fault.isArmed = false
    expect(outcome.text).toContain(expected)
    if (name === 'written') {
      expect(outcome.text).toContain('published the escalation target opus')
      expect(outcome.text).toContain(scopeFile('sid'))
    } else expect(outcome.text).not.toContain('published the escalation target')
  })
}

// contract: escalate_unit that published a changed target and then found the unit already at it stops, naming the publication, never refused
test('an escalation already at the newly published target stops, naming the publication', async ($, on) => {
  const model = { value: 'default' }
  await spawnCheap($, on, { model: 'opus', effort: 'high', reason: 'r' }, { configModel: () => model.value })
  model.value = 'opus'
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(outcome.text).toContain('escalate_unit stopped: ')
  expect(outcome.text).toContain('already')
  expect(outcome.text).toContain('published the escalation target opus')
})

// contract: escalate_unit whose resume did not finish after a written publication keeps that kind and adds the publication to what it did
test('an escalation whose resume failed after a written publication names the publication', async ($, on) => {
  const starts = { count: 0 }
  const model = { value: 'default' }
  const { world, agent } = await spawnCheap($, on, undefined, { configModel: () => model.value, failRun: argv => {
    if (argv[0] === 'herdr' && argv[1] === 'agent' && argv[2] === 'start') starts.count += 1
    return starts.count > 1 && argv[0] === 'herdr' && argv[1] === 'workspace' && argv[2] === 'list' ? { exitCode: 1, stderr: 'herdr: server not running' } : undefined
  } })
  Object.assign(agent, { isSlow: true, isDeaf: true })
  model.value = 'opus'
  const escalating = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  await world.clock.advance(300000)
  const outcome = await escalating
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('escalate_unit did not finish')
  expect(outcome.text).toContain('published the escalation target opus')
})

// contract: escalate_unit whose scope write failed after its temporary file was written did not finish, naming the scope file
test('an escalation whose scope write failed uncertainly did not finish, naming the scope file', async ($, on) => {
  const fault = { isArmed: false }
  const model = { value: 'default' }
  await spawnCheap($, on, undefined, { configModel: () => model.value,
    beforeRun: argv => { if (fault.isArmed && argv[0] === 'mv' && argv.includes(scopeFile('sid'))) throw new Error('mv lost') } })
  model.value = 'opus'
  fault.isArmed = true
  const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  fault.isArmed = false
  expect(outcome.text).toContain('escalate_unit did not finish')
  expect(outcome.text).toContain(scopeFile('sid'))
})

// contract: an escalation failure notice whose record write goes unanswered tells the user whether it was recorded is unknown, naming the spawn record, never that it could not be
test('a notice record write that goes unanswered warns the user that whether it was recorded is unknown', async ($, on) => {
  const fault = { isOn: false }
  const resumeFault = listFailsAfterLevelWrite(fault)
  const box: { world?: World } = {}
  const { world, agent } = await spawnCheap($, on, undefined, { ...resumeFault, renameFails: target => {
    if (resumeFault.renameFails?.(target) === true) return true
    if (target !== record || !box.world || !isStaging(box.world, 'escalationUndelivered')) return false
    box.world.hostLocks.kill(spawnLockFile, 'sid')
    return false
  } })
  box.world = world
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  await runTick(world)
  const warnings = readUserBox(world)
  expect(warnings).toEqual([expect.stringContaining(`Whether the coordinator recorded #12's escalation failure notice on its spawn record ${record} is unknown`)])
  expect(warnings.join('\n')).not.toContain('could not record')
})

for (const [name, key] of [['the notice record', 'escalationUndelivered'], ['the told notice clear', 'escalationFailure']] as const) {
  // contract: an escalation notice write whose spawn lock is lost between staging and rename leaves a competing writer's record byte for byte until the next write under a lock, and the notice is never sent twice
  test(`${name} after a lost lock keeps a competing writer's record and sends the notice once`, async ($, on) => {
    const fault = { isOn: false }
    const resumeFault = listFailsAfterLevelWrite(fault)
    const race: { isArmed: boolean; competitor: string; seen?: string } = { isArmed: true, competitor: '' }
    const box: { world?: World } = {}
    const { world, agent } = await spawnCheap($, on, undefined, { ...resumeFault, afterWrite: path => {
      const current = box.world
      if (!current || !path.startsWith(`${records}/spawn/.tmp-`)) return
      // why: a later write, under its own lock, may legitimately record the remembered notice told, so the record is taken as the lost write left it, before that write.
      if (!race.isArmed && race.competitor && race.seen === undefined) { race.seen = current.files.get(record); return }
      if (!race.isArmed || !(current.files.get(path) ?? '').includes(`"${key}"`)) return
      race.isArmed = false
      current.hostLocks.kill(spawnLockFile, 'sid')
      race.competitor = JSON.stringify({ ...readSpawnRecord(current, 12), sessionId: 'handed-off' })
      current.files.set(record, race.competitor)
    } })
    box.world = world
    await $.session.start({ cwd: root, surface: null, isInteractive: false })
    agent.isWorking = true
    await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
    agent.isWorking = false
    await runTick(world)
    await runTick(world)
    expect(race.competitor).not.toBe('')
    expect(race.seen ?? world.files.get(record)).toBe(race.competitor)
    expect(countNotices(world)).toBe(1)
  })
}

// contract: an escalation failure notice whose told clear goes unanswered is never sent again, and the next tick clears the record
test('a told notice clear that goes unanswered is not sent again, and the next tick clears it', async ($, on) => {
  const fault = { isOn: false }
  const resumeFault = listFailsAfterLevelWrite(fault)
  const clear = { isArmed: true }
  const box: { world?: World } = {}
  const { world, agent } = await spawnCheap($, on, undefined, { ...resumeFault, renameFails: target => {
    if (resumeFault.renameFails?.(target) === true) return true
    if (!clear.isArmed || target !== record || !box.world || !isStaging(box.world, 'escalationFailure')) return false
    clear.isArmed = false
    box.world.hostLocks.kill(spawnLockFile, 'sid')
    return true
  } })
  box.world = world
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  await runTick(world)
  await runTick(world)
  await runTick(world)
  expect(countNotices(world)).toBe(1)
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('escalationUndelivered')
})

for (const isWorking of [false, true]) {
  // contract: escalate_unit that finds the unit raised to the target only once it holds the spawn lock answers it is already there, and closes, starts and records nothing
  test(`an ${isWorking ? 'working' : 'idle'} unit raised while escalate_unit waited for the lock is already at the target`, async ($, on) => {
    const { world, agent } = await spawnCheap($, on)
    agent.isWorking = isWorking
    holdSpawnLock(world)
    const pending = callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
    await awaitSpawnWaiter(world)
    const { escalation, ...raised } = readSpawnRecord(world, 12)
    world.files.set(record, JSON.stringify({ ...raised, model: 'default', effort: 'high' }))
    releaseSpawnLock(world)
    await world.clock.advance(1000)
    const outcome = await pending
    expect(escalation).toBeUndefined()
    expect(outcome.text).toContain('is already the escalation target')
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    expect(unitArgvs(world)).toHaveLength(1)
    expect(readSpawnRecord(world, 12)).not.toHaveProperty('escalation')
  })
}
