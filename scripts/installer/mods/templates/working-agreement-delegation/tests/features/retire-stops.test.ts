import { expect } from 'claude-code/testing'
import { callModTool, readRevision, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { seedUnit } from '../support/parallel-worktrees'
import { coordinatorHost, records, seedHostRecord } from '../support/world'
import type { Checkout, Graph, Options, World } from '../support/world'
import { mailBox, unitAt } from '../support/mail'
import { aside, branch, claudeDir, createScene, delegate, failing, isIntact, listMail, mailArchive, repository, spawnLock, stamp, transcripts, worktree } from '../support/retire'
import type { Host, Scene } from '../support/retire'

/**
 * A stop of a marked retirement: the faults that cause it, armed once the unit's session closed, the repository and herdr it runs in,
 * what the scene holds first, whether its effect is unproven, and a step its answer names as done.
 */
interface StopCase {
  name: string; faults: (armed: () => boolean, world: () => World) => Options; checkout?: () => Checkout; host?: Host
  seed?: (scene: Scene) => void; isUnproven?: boolean; done: string
}

/** Every stop a retirement makes after its mark, as the criteria list them. */
const stops: StopCase[] = [
  { name: 'the tip ref cannot be created', faults: armed => ({ failRun: failing(armed, `update-ref refs/retired/12/${stamp}`) }), done: `keeping the tip as refs/retired/12/${stamp} failed` },
  { name: 'the checkout\'s HEAD is unreadable', faults: armed => ({ failRun: failing(armed, `${worktree} rev-parse HEAD`, { exitCode: 128, stderr: 'fatal: bad HEAD' }) }),
    done: 'reading the checkout\'s HEAD failed: git cannot read it' },
  { name: 'the checkout\'s HEAD is at another commit', faults: armed => ({ failRun: failing(armed, `${worktree} rev-parse HEAD`, { exitCode: 0, stdout: 'm0\n' }) }),
    done: 'reading the checkout\'s HEAD failed: it is at m0, not u1' },
  { name: 'the worktree move fails', faults: armed => ({ failRun: failing(armed, 'worktree move') }), done: `tip of ${branch} kept as refs/retired/12/${stamp}` },
  { name: 'the worktree move is unproven', isUnproven: true, done: `\`git worktree move '${worktree}' '${aside}'\` ran`,
    faults: (armed, world) => ({ beforeRun: argv => { if (armed() && argv.join(' ').includes('worktree move')) world().hostLocks.kill(spawnLock, 'sid') } }) },
  { name: 'the worktree move rejects', isUnproven: true, done: 'a git call setting its checkout and branch aside failed to answer',
    faults: armed => ({ beforeRun: argv => { if (armed() && argv.join(' ').includes('worktree move')) throw new Error('the process call rejected') } }) },
  landThenReject('the tip ref is written but its call rejects', `update-ref refs/retired/12/${stamp}`, refs => ({ ...refs, [`refs/retired/12/${stamp}`]: 'u1' })),
  landThenReject('the branch is deleted but its call rejects', `update-ref -d refs/heads/${branch}`, refs => Object.fromEntries(Object.entries(refs).filter(([name]) => name !== branch))),
  { name: 'the detach fails', faults: armed => ({ failRun: failing(armed, 'update-ref --no-deref HEAD') }), done: `checkout moved to '${aside}'` },
  { name: 'the branch deletion fails', faults: armed => ({ failRun: failing(armed, `update-ref -d refs/heads/${branch}`) }), done: 'its HEAD detached at u1' },
  { name: 'the archive write fails, with a checkout', faults: armed => ({ renameFails: target => armed() && target === `${records}/retired/12-${stamp}.json` }),
    done: `branch ${branch} deleted; writing the archive record failed` },
  { name: 'the archive write fails, without a checkout', faults: armed => ({ renameFails: target => armed() && target === `${records}/retired/12-${stamp}.json` }),
    checkout: () => ({ ...repository(), worktrees: { '/repo': { branch: 'main' } } }), host: { isAbsent: true },
    seed: scene => { seedHostRecord(scene.world, scene.session, JSON.stringify({ ...coordinatorHost, pid: 301, pidStart: '8001' })) },
    done: `branch ${branch} deleted; writing the archive record failed` },
  { name: 'the mail archive directory cannot be created', faults: armed => ({ failRun: failing(armed, `mkdir -p -- ${mailArchive}`) }),
    done: `archive record written; its mail archive directory ${mailArchive} could not be created` },
  ...['new', 'cur', 'bad', 'tmp'].map((box): StopCase => ({ name: `the ${box} box move fails`, seed: scene => { seedBoxes(scene) },
    faults: armed => ({ renameFails: target => armed() && target === `${mailArchive}/${unitAt(12)}/${box}` }), done: `cannot move ${mailBox(12)}/${box}: rename failed` })),
  { name: 'the core release fails', faults: armed => ({ renameFails: target => armed() && target.startsWith(`${records}/u/.tmp-`) }),
    done: 'releasing its core records stopped: cannot move' },
  { name: 'the core release is unanswered', isUnproven: true, done: `), so whether it is still in place is unknown; check ${records}/u/`,
    faults: armed => ({ beforeRun: argv => { if (armed() && argv[0] === 'mv' && argv[1] === '-f' && /\/u\/[^/]+\.json$/.test(argv[3] ?? '')) throw new Error('the process call rejected') } }) },
  { name: 'a record removal fails', seed: seedStall, faults: armed => ({ renameFails: target => armed() && target.startsWith(`${records}/stalls/.tmp-`) }),
    done: 'removing its mailbox, records and transcript failed: cannot move' },
  { name: 'a record removal is lost', seed: scene => { clearBoxes(scene); seedStall(scene) },
    done: 'removing its mailbox, records and transcript failed: this process lost the spawn lock before',
    faults: (armed, world) => ({ beforeRun: argv => { if (armed() && argv[0] === 'mv' && /\/s\/[^/]+\.json$/.test(argv[3] ?? '')) world().hostLocks.kill(spawnLock, 'sid') } }) },
  { name: 'a box move is unanswered', isUnproven: true, seed: scene => { seedBoxes(scene) }, done: `${mailBox(12)}/new was moved, so whether it is still in place is unknown`,
    faults: (armed, world) => ({ renameFails: target => {
      if (armed() && target === `${mailArchive}/${unitAt(12)}/new`) world().hostLocks.kill(spawnLock, 'sid')
      return false
    } }) },
  { name: 'a record removal is unanswered', isUnproven: true, seed: seedStall, done: 'was moved, so whether it is still in place is unknown',
    faults: (armed, world) => ({ renameFails: target => {
      if (armed() && target.startsWith(`${records}/stalls/.tmp-`)) world().hostLocks.kill(spawnLock, 'sid')
      return false
    } }) },
  { name: 'a transcript removal fails', faults: armed => ({ renameFails: target => armed() && target.startsWith(`${transcripts}/.tmp-`) }),
    done: 'removing its mailbox, records and transcript failed: cannot move' },
]
/** The read-back faults after a failed spawn-record rename that still prove nothing removed. */
const readBackFaults: { name: string; options: (armed: () => boolean) => Options }[] = [
  { name: 'the read-back after a failed rename fails', options: () => ({ existsFault: path => path === `${records}/spawn/12.json` ? 'reject' : undefined }) },
  { name: 'the read-back reads absent while the spawn bucket cannot be listed', options: armed => ({ existsFault: path => armed() && path === `${records}/spawn/12.json` ? 'absent' : undefined,
    listFails: directory => armed() && directory === `${records}/spawn` }) },
]
/** Each read fault in a retirement's inventory, the path it names, and what the scene holds first. */
const readFaults: { name: string; path: string; options: (armed: () => boolean) => Options; seed?: (scene: Scene) => void }[] = [
  { name: 'a box stat without proven absence', path: `${mailBox(12)}/cur`, seed: scene => { seedBoxes(scene) },
    options: armed => ({ statFails: path => armed() && path === `${mailBox(12)}/cur`, listFails: directory => armed() && directory === `${mailBox(12)}` }) },
  { name: 'the mail bucket listing', path: `${records}/mail`, options: armed => ({ listFails: directory => armed() && directory === `${records}/mail` }) },
  { name: 'the transcript listing', path: `${claudeDir}/projects`, options: armed => ({ listFails: directory => armed() && directory === `${claudeDir}/projects` }) },
  { name: 'the delegated listing', path: `${records}/delegated`, options: armed => ({ listFails: directory => armed() && directory === `${records}/delegated` }),
    seed: scene => { scene.world.files.set(`${records}/delegated/other.json`, JSON.stringify({ branch: 'feat/99-other' })) } },
  { name: 'a listed delegated record', path: `${records}/delegated/other.json`, options: armed => ({ failRead: path => armed() && path === `${records}/delegated/other.json` }),
    seed: scene => { scene.world.files.set(`${records}/delegated/other.json`, JSON.stringify({ branch: 'feat/99-other' })) } },
]

/**
 * Builds a stop whose git write lands in the repository and whose call then rejects, so the retirement cannot tell it landed.
 * @param name - The case's name.
 * @param command - The git arguments the write's command line holds.
 * @param land - The refs once the write landed.
 * @returns The stop case, judged unknown.
 */
function landThenReject(name: string, command: string, land: (refs: Graph['refs']) => Graph['refs']): StopCase {
  // why: each test gets its own checkout, built when it asks, so the fault lands the write in that test's repository.
  const live: { checkout?: Checkout } = {}
  const checkout = (): Checkout => {
    live.checkout = repository()
    return live.checkout
  }
  return { name, isUnproven: true, done: 'a git call setting its checkout and branch aside failed to answer', checkout,
    faults: armed => ({ beforeRun: argv => {
      const graph = live.checkout?.graph
      if (!armed() || !live.checkout || !graph || !argv.join(' ').includes(command)) return
      live.checkout.graph = { ...graph, refs: land(graph.refs) }
      throw new Error('the process call rejected')
    } }) }
}

/**
 * Seeds the unit's stall record, a layer record the retirement still removes under its spawn lock.
 * @param scene - The scene.
 */
function seedStall(scene: Scene): void {
  scene.world.files.set(`${records}/stalls/12.json`, '{}')
}

/**
 * Seeds one message in each of the unit's mailbox boxes.
 * @param scene - The scene.
 */
const seedBoxes = (scene: Scene): void => { for (const box of ['new', 'cur', 'bad', 'tmp']) scene.world.files.set(`${mailBox(12)}/${box}/m-${box}.json`, '{}') }

/**
 * Removes every message of the unit's mailbox, so its first removal is a record's.
 * @param scene - The scene.
 */
const clearBoxes = (scene: Scene): void => { for (const path of [...scene.world.files.keys()].filter(each => each.startsWith(`${records}/mail/`))) scene.world.files.delete(path) }

/**
 * Spawns the scene's marked unit three times, plainly, with another session declaring the issue, and with the cap full, and checks each
 * is refused with the retirement text while nothing starts, no branch is created and no mail is written.
 * @param $ - The test's engine.
 * @param scene - The scene.
 */
async function expectSpawnsRefused($: Parameters<typeof callModTool>[0], scene: Scene): Promise<void> {
  const { world } = scene
  const record = world.files.get(`${records}/spawn/12.json`)
  const tip = await readRevision(world, branch)
  const mail = listMail(world)
  const runs = world.runs.length
  const variants = [() => undefined, async () => {
    await seedUnit(world, 'manual', { branch, issues: [12] })
    seedHostRecord(world, 'manual', JSON.stringify(coordinatorHost))
  }, () => {
    scene.workspaces.push(...[1, 2, 3, 4].map(issue => ({ id: `r${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: { status: 'working' as const, name: `issue-${issue}` } })))
  }]
  for (const variant of variants) {
    await variant()
    const spawned = await callModTool($, 'spawn', { number: 12 })
    expect(spawned).toEqual({ text: expect.stringContaining(`spawn refused: retirement ${stamp} of #12's unit is unfinished (branch ${branch})`), isError: true })
    expect(spawned.text).toContain('Nothing was started.')
  }
  expect(world.runs.slice(runs).filter(run => /^herdr (?:agent start|worktree create)|^git (?:branch|worktree add)|update-ref (?:-m branch: )?refs\/heads\//.test(run))).toEqual([])
  expect(await readRevision(world, branch)).toBe(tip)
  expect(listMail(world)).toEqual(mail)
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
}

// contract: a spawn after a retirement that stopped at its archive write is refused, starting no session, creating no branch and sending no mail
test('a spawn after a retirement stopped at its archive write is refused and changes nothing', async ($, on) => {
  const scene = await createScene(on, { renameFails: target => /\/retired\/12-\d{8}T\d{6}Z\.json$/.test(target) })
  const { world } = scene
  delegate(world, [12])
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(true)
  const mail = [...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`)).sort()
  const runs = world.runs.length
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual({ text: expect.stringContaining(`retirement ${stamp} of #12's unit is unfinished`), isError: true })
  expect(world.runs.slice(runs).filter(run => /^herdr (?:agent start|worktree create)|^git (?:branch|worktree add)/.test(run))).toEqual([])
  expect(await readRevision(world, branch)).toBe('')
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`)).sort()).toEqual(mail)
})

// contract: during a GitHub outage, a spawn of a unit whose retirement stopped is refused with the retirement text first, never with the issue read's failure
test('a spawn after a stopped retirement is refused as unfinished while GitHub reads fail', async ($, on) => {
  const outage = { isOn: false }
  const scene = await createScene(on, { renameFails: target => /\/retired\/12-\d{8}T\d{6}Z\.json$/.test(target),
    failRun: argv => outage.isOn && argv[0] === 'gh' ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' } : undefined })
  delegate(scene.world, [12])
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(true)
  outage.isOn = true
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual({ text: expect.stringContaining(`retirement ${stamp} of #12's unit is unfinished`), isError: true })
  expect(spawned.text).not.toContain('cannot read #12')
})

for (const each of stops) {
  // contract: a retirement that stops after its retiring mark answers stopped, or did not finish for an unproven host effect, names what it did, lists what is left in order with the spawn record last, and leaves the mark, so a spawn after it, plain, with another session declaring the issue or with the cap full, is refused with the retirement text and starts, cuts and sends nothing
  test(`a retirement stopped when ${each.name} leaves the mark, and spawn is refused`, async ($, on) => {
    const holder: { world?: World; isClosed: boolean } = { isClosed: false }
    const armed = (): boolean => holder.isClosed
    const scene = await createScene(on, { ...each.faults(armed, () => holder.world as World) }, each.checkout?.() ?? repository(),
      { ...each.host, onClose: () => { holder.isClosed = true } })
    holder.world = scene.world
    if (each.host?.isAbsent) holder.isClosed = true
    delegate(scene.world, [12])
    each.seed?.(scene)
    const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(each.isUnproven ? 'retire_unit did not finish' : `retire_unit stopped: #12's retirement: ${each.host?.isAbsent ? '' : 'session stopped; '}`)
    expect(outcome.text).toContain(each.done)
    expect(outcome.text).toContain(`retirement ${stamp} of #12's unit is unfinished (branch ${branch}): `)
    const steps = outcome.text.split('\n').filter(line => /^\d+\. /.test(line))
    // why: an unfinished answer closes its error with the check, so its last step carries that tail.
    expect(steps.at(-1)?.replace(/\): it may have done part of its work; .*$/, '')).toBe(`${steps.length}. last, remove the spawn record ${records}/spawn/12.json`)
    expect(JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual(expect.objectContaining({ retiring: stamp, retiringBranch: branch }))
    expect(outcome.text).not.toContain('Retired')
    await expectSpawnsRefused($, scene)
  })
}

// contract: a retirement whose first call to the core's release fails says that the core may have removed the first of the unit's records, and leaves the retiring mark
test('a first core release call that fails says the core may have removed a record', async ($, on) => {
  const fault = { isArmed: false }
  // why: the mail archive's directory is the last thing made before the core's release, so the plan's probe of the release passes and only its first call fails.
  const scene = await createScene(on, { failRun: argv => {
    if (argv.join(' ').includes(`mkdir -p -- ${mailArchive}`)) fault.isArmed = true
    return fault.isArmed && argv.includes('hash-object') ? { exitCode: 128, stderr: 'fatal: hash failed' } : undefined
  } })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('the core\'s release call failed (fatal: hash failed), and the core may have removed the first of its records')
  expect(outcome.text).not.toContain('Retired')
  expect(JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual(expect.objectContaining({ retiring: stamp, retiringBranch: branch }))
})

// contract: the retiring mark is written after the session close and before any other change: when its write fails, the retirement stops with the session closed and nothing else changed, and a later spawn resumes the unit
test('a retiring mark that cannot be written stops the retirement with nothing else changed, and spawn resumes', async ($, on) => {
  const holder = { isClosed: false, renames: 0 }
  // why: after the close, the first rename of the record clears its dispatched close and the later ones, its retry included, write the mark; only those fail.
  const scene = await createScene(on, { renameFails: target => holder.isClosed && target === `${records}/spawn/12.json` && ++holder.renames >= 2 }, repository(),
    { onClose: () => { holder.isClosed = true } })
  const { world } = scene
  delegate(world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: `[working-agreement-delegation] retire_unit stopped: #12's retirement: session stopped; its retiring mark could not be written to ${records}/spawn/12.json `
    + '(rename failed), so nothing else changed, and a later spawn resumes its unit as before', isError: true })
  expect(world.runs).toContain('herdr workspace close w1')
  expect(await isIntact(scene)).toBe(true)
  expect(await readRevision(world, `refs/retired/12/${stamp}`)).toBe('')
  expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).not.toHaveProperty('retiring')
  holder.isClosed = false
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 resumed'), isError: false })
})

// contract: a retiring mark whose fenced rename goes unanswered leaves the retirement unfinished, its mark unknown and nothing else changed, and a later spawn follows the record a strict read finds
test('an unanswered retiring mark leaves the retirement unfinished, and spawn follows the record on disk', async ($, on) => {
  const holder: { world?: World; isClosed: boolean; renames: number } = { isClosed: false, renames: 0 }
  // why: after the close, the first rename of the record clears its dispatched close and the second writes the mark; only the second goes unanswered.
  const scene = await createScene(on, { renameFails: target => {
    if (holder.isClosed && target === `${records}/spawn/12.json` && ++holder.renames === 2 && holder.world) holder.world.hostLocks.kill(spawnLock, 'sid')
    return false
  } }, repository(), { onClose: () => { holder.isClosed = true } })
  const { world } = scene
  holder.world = world
  delegate(world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain(`retire_unit did not finish (#12's retirement: session stopped; whether its retiring mark was written to ${records}/spawn/12.json is unknown`)
  expect(outcome.text).toContain('nothing else changed')
  expect(await readRevision(world, branch)).toBe('u1')
  expect(scene.checkout.worktrees?.[worktree]).toBeDefined()
  expect(await readRevision(world, `refs/retired/12/${stamp}`)).toBe('')
  holder.isClosed = false
  const isMarked = 'retiring' in (JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}') as Record<string, unknown>)
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual(isMarked ? { text: expect.stringContaining(`spawn refused: retirement ${stamp}`), isError: true }
    : { text: expect.stringContaining('#12 resumed'), isError: false })
})

// contract: a second retirement of a marked unit is refused with the retirement text, keeps the first retirement's stamp and moves no checkout again
test('a second retirement of a marked unit is refused, keeping the stamp and the checkout', async ($, on) => {
  const scene = await createScene(on, { renameFails: target => target === `${records}/retired/12-${stamp}.json` })
  const { world } = scene
  delegate(world, [12])
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(true)
  const record = world.files.get(`${records}/spawn/12.json`)
  const worktrees = JSON.stringify(scene.checkout.worktrees)
  const runs = world.runs.length
  const again = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(again).toEqual({ text: expect.stringContaining(`retire_unit refused: retirement ${stamp} of #12's unit is unfinished (branch ${branch}): no archive record of it was written`), isError: true })
  expect(again.text).toContain('Nothing was changed.')
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
  expect(JSON.stringify(scene.checkout.worktrees)).toBe(worktrees)
  expect(world.runs.slice(runs).filter(run => /worktree move|update-ref|herdr workspace close/.test(run))).toEqual([])
  expect((await runFlowCommand($, 'retire #12')).text).toContain(`retirement ${stamp} of #12's unit is unfinished`)
})

for (const status of ['idle', 'working'] as const) {
  // contract: escalate_unit on a unit a retirement marks between its unlocked read and its locked one, idle (escalateUnit's read) or working (requestEscalation's read), is refused with the retirement text: no close, no level write, no request
  test(`escalate_unit on a ${status} unit marked after its first read is refused, closing, writing and requesting nothing`, async ($, on) => {
    const fault = { isArmed: false }
    const holder: { world?: World } = {}
    const level = { model: 'haiku', effort: 'low', reason: 'a typo fix' }
    const scene = await createScene(on, { beforeHerdr: () => {
      if (!fault.isArmed || !holder.world) return
      fault.isArmed = false
      holder.world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...JSON.parse(holder.world.files.get(`${records}/spawn/12.json`) ?? '{}') as object, retiring: stamp, retiringBranch: branch }))
    } })
    const { world, session } = scene
    holder.world = world
    delegate(world, [12])
    const lowered = { isStarted: true, isPrompted: true, mode: 'default', sessionId: session, ...level }
    world.files.set(`${records}/spawn/12.json`, JSON.stringify(lowered))
    const agent = scene.workspaces[0]?.agent
    if (agent) agent.status = status
    fault.isArmed = true
    const outcome = await callModTool($, 'escalate_unit', { number: 12, reason: 'stuck' })
    expect(outcome).toEqual({ text: expect.stringContaining(`escalate_unit refused: retirement ${stamp} of #12's unit is unfinished (branch ${branch})`), isError: true })
    expect(outcome.text).toContain('Nothing was escalated.')
    expect(fault.isArmed).toBe(false)
    expect(world.runs.filter(run => run.startsWith('herdr workspace close'))).toEqual([])
    expect(JSON.parse(world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual({ ...lowered, retiring: stamp, retiringBranch: branch })
  })
}

// group: Final removal of the spawn record
// contract: a spawn-record removal whose fenced rename goes unanswered leaves the retirement unfinished, never "Retired"
test('an unanswered spawn-record removal leaves the retirement unfinished, never retired', async ($, on) => {
  const holder: { world?: World } = {}
  const scene = await createScene(on, { renameFails: target => {
    if (target.startsWith(`${records}/spawn/.tmp-`) && holder.world) holder.world.hostLocks.kill(spawnLock, 'sid')
    return false
  } })
  holder.world = scene.world
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('retire_unit did not finish')
  expect(outcome.text).toContain(`this process lost the spawn lock while ${records}/spawn/12.json was moved, so whether it is still in place is unknown`)
  expect(outcome.text).not.toContain('Retired')
})

for (const fault of [{ name: 'the rename fails', options: (): Options => ({}) }, ...readBackFaults]) {
  // contract: a spawn-record removal whose rename failed stops the retirement with the marked record on disk unless an ancestor's listing proves it gone, never counting it removed
  test(`a spawn-record removal stops when ${fault.name}, the marked record still on disk`, async ($, on) => {
    const holder = { isClosed: false }
    const scene = await createScene(on, { ...fault.options(() => holder.isClosed), renameFails: target => target.startsWith(`${records}/spawn/.tmp-`) }, repository(),
      { onClose: () => { holder.isClosed = true } })
    delegate(scene.world, [12])
    const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
    expect(outcome.text).toContain(`retire_unit stopped: #12's retirement: session stopped; `)
    expect(outcome.text).toContain(`its mailbox, records and transcript removed; cannot move ${records}/spawn/12.json: rename failed`)
    expect(outcome.text.split('\n').at(-1)).toBe(`1. last, remove the spawn record ${records}/spawn/12.json`)
    expect(JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual(expect.objectContaining({ retiring: stamp }))
  })
}

// contract: a spawn-record removal whose rename landed but whose set-aside copy could not be deleted retires the unit, naming that copy
test('a landed spawn-record removal whose aside cannot be deleted retires the unit and names the aside', async ($, on) => {
  const scene = await createScene(on, { failRun: argv => argv[0] === 'rm' && (argv.at(-1) ?? '').startsWith(`${records}/spawn/.tmp-`) ? { exitCode: 1, stderr: 'rm: busy' } : undefined })
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(outcome.text).toMatch(new RegExp(`remove by hand the set-aside copies it could not delete: '${records}/spawn/\\.tmp-[^']+'`))
  expect(scene.world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

for (const fault of readFaults) {
  // contract: a read fault in the retirement's inventory stops it before any removal, naming the path it could not read, and never answers "Retired"
  test(`${fault.name} that cannot be read stops the retirement before any removal, naming it`, async ($, on) => {
    const holder = { isClosed: false }
    const scene = await createScene(on, fault.options(() => holder.isClosed), repository(), { onClose: () => { holder.isClosed = true } })
    delegate(scene.world, [12])
    fault.seed?.(scene)
    const mail = listMail(scene.world)
    const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
    expect(outcome.text).toContain(`retire_unit stopped: #12's retirement: session stopped; `)
    expect(outcome.text).toContain(fault.path)
    expect(outcome.text).not.toContain('Retired')
    expect(await isIntact(scene)).toBe(true)
    expect(listMail(scene.world)).toEqual(mail)
  })
}

// contract: the removal works from the plan re-read after the session close, so a record created while the session closed is removed; with the first other removal failing, the marked spawn record is still on disk
test('a record created during the session close is removed, and a failed first removal leaves the marked spawn record', async ($, on) => {
  const created = `${records}/stalls/12.json`
  const scene = await createScene(on, {}, repository(), { onClose: () => { scene.world.files.set(created, '{}') } })
  delegate(scene.world, [12])
  expect(await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).toEqual({ text: expect.stringContaining('Retired #12\'s unit'), isError: false })
  expect(scene.world.files.has(created)).toBe(false)
})

test('a failed first removal leaves the record created during the close and the marked spawn record', async ($, on) => {
  const created = `${records}/stalls/12.json`
  const holder: { world?: World } = {}
  const scene = await createScene(on, { renameFails: target => target.startsWith(`${records}/u/.tmp-`) }, repository(),
    { onClose: () => { holder.world?.files.set(created, '{}') } })
  holder.world = scene.world
  delegate(scene.world, [12])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.text).toContain(`. remove ${created}\n`)
  expect(scene.world.files.has(created)).toBe(true)
  expect(JSON.parse(scene.world.files.get(`${records}/spawn/12.json`) ?? '{}')).toEqual(expect.objectContaining({ retiring: stamp, retiringBranch: branch }))
})
