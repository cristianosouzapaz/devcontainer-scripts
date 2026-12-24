import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { noFlow } from '../support/builders'
import { callModTool, declareFlow, readPromptContext, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { listBoundaryWrites, listLive, listNotLive, listToolsOfClass, markBoundaries, markerFile, markerOptions, placeMarker } from '../support/live-copy'
import type { BoundaryWrites, MarkerCase } from '../support/live-copy'
import { createTestPort, createWorld, records } from '../support/world'
import type { Options } from '../support/world'
import { readLiveCopy } from '../../hooks/core/live-copy'
import { describeNotLive, markForAgent, modToolPrefix } from '../../hooks/domain/messages'

/** No write on any boundary. */
const unwritten: BoundaryWrites = { github: [], git: [], host: [] }
/** A plain directory outside every repository, where a fresh session is inert. */
const directory = '/workspace/brainstorm'
/** What every not-live refusal points to, on the PC, for the machine that is live. */
const status = 'devkit-switch status'
/** A marker that reads not live, for the rows one such state is enough for. */
const fenced = listNotLive().find(each => each.names === 'fenced')!
/** A marker that cannot be read because its read fails, beside the fixture's unreadable contents. */
const readFailure: MarkerCase & { names: string } = { name: 'unreadable: read error', content: '{"state":"live"}\n', reading: 'not live', names: 'unreadable' }
/** A project root right under `/`, which the world holds only where a row puts a file in it, as a machine with no project volume does not. */
const firstLevelRoot = '/absent'
/** How a marker whose absence nothing proves reads. */
const unproven = { kind: 'not-live', state: 'unreadable' } as const
/** Commands a write guard judges: the closed list, a raw issue write, a records write, a typed `/flow` step and the Verify approval script. */
const guardedCommands = ['git -C /repo push', 'cd /repo && git commit -m x', 'gh pr merge 1 -R o/r', 'gh issue create -R o/r -t x -b y',
  `echo x > ${records}/s/other.json`, 'herdr pane send-text w1:p2 \'/flow approve x\'', 'bash approve-verify.sh']

/**
 * Builds the options of a world whose marker read fails for the read-error case, or that holds the layout a case names.
 * @param marker - The case.
 * @returns The options it adds.
 */
const markerWorld = (marker: MarkerCase): Options => marker === readFailure ? { failRead: path => path === markerFile } : markerOptions(marker)

/**
 * Asserts a refusal names the marker's state and where the live machine is named.
 * @param text - The refusal.
 * @param state - The state it must name.
 * @param what - What was refused, for the failure message.
 */
function expectRefusal(text: string | undefined, state: string, what: string): void {
  expect(text ?? '', what).toContain(`its live-copy marker reads ${state}`)
  expect(text ?? '', what).toContain(status)
}

/**
 * Drives every call of the core's a not-live copy refuses, in a governed session: each write-class tool of its catalog, the user's flow
 * starts, and each guarded command; an ordinary command passes.
 * @param $ - The test's engine.
 * @returns Each refusal by what was called, and the ordinary command's deny.
 */
async function driveWrites($: Engine): Promise<{ refusals: [string, string | undefined][]; ordinary: string | undefined }> {
  const refusals: [string, string | undefined][] = []
  for (const tool of await listToolsOfClass('write')) {
    const outcome = await callModTool($, tool)
    refusals.push([tool, outcome.deny ?? outcome.text])
  }
  for (const command of ['trivial', 'follow-up #1']) refusals.push([`/flow ${command}`, (await runFlowCommand($, command)).text])
  for (const command of guardedCommands) refusals.push([command, (await $.tool.call({ tool: 'Bash', command })).deny])
  return { refusals, ordinary: (await $.tool.call({ tool: 'Bash', command: 'ls' })).deny }
}

for (const marker of [...listNotLive(), readFailure]) {
  // contract: on a copy whose marker reads not live (each not-live state of the shared fixture, and an unreadable marker), every write-class tool of the core's catalog, declare_flow, Verify and run among them, /flow trivial and /flow follow-up, and every command a write guard judges are refused naming the marker's state and devkit-switch status, while an ordinary command passes
  test(`a copy whose marker reads ${marker.name} refuses every write naming ${marker.names}`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow, ...markerWorld(marker) })
    placeMarker(world, marker.content, marker.layout)
    await startSession($)
    const { refusals, ordinary } = await driveWrites($)
    expect(refusals.map(([what]) => what)).toEqual(expect.arrayContaining(['declare_flow', 'verify', 'run']))
    for (const [what, text] of refusals) expectRefusal(text, marker.names, what)
    expect(ordinary).toBeUndefined()
  })

  // contract: in an inert session (fresh, outside every repository) on a copy whose marker reads not live, every command a write guard judges is refused naming the marker's state and devkit-switch status, while an ordinary command passes
  test(`an inert session on a copy whose marker reads ${marker.name} refuses guarded commands naming ${marker.names}`, async ($, on) => {
    on('tool.check', () => ({ decision: 'allow' }))
    const world = createWorld(on, { branch: 'main' }, { session: noFlow, isOutsideRepo: true, isStateAbsent: true, walkStop: 'root', cwd: directory, ...markerWorld(marker) })
    placeMarker(world, marker.content, marker.layout)
    await startSession($)
    for (const command of guardedCommands) expectRefusal((await $.tool.call({ tool: 'Bash', command })).deny, marker.names, command)
    expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  })
}

// contract: while the read that says whether the copy is live fails, every write-class tool of the core's catalog and a core tool this load never registered are refused by the core's guard as a check that failed, writing no boundary
test('a write-class tool of the core is refused while whether the copy is live cannot be judged', async ($, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, envFails: name => fault.isArmed && name === 'PERSISTENT_DATA_PROJECT_ROOT' })
  placeMarker(world, fenced.content)
  await startSession($)
  const writeTools = [...await listToolsOfClass('write'), 'no_such_tool']
  expect(writeTools).toEqual(expect.arrayContaining(['declare_flow', 'verify', 'run', 'issue_comment']))
  fault.isArmed = true
  const mark = markBoundaries(world)
  for (const tool of writeTools) {
    expect((await $.tool.call({ tool: `${modToolPrefix}${tool}` } as never)).deny, tool).toContain('The check failed, so the call is denied')
  }
  expect(listBoundaryWrites(world, mark)).toEqual(unwritten)
})

// contract: on a copy that is not live, a unit's prompt carries only the core's not-live line, with no flow line
test('a unit\'s prompt on a not-live copy carries only the not-live line', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'fix', issues: [1] }, ...markerWorld(fenced) })
  placeMarker(world, fenced.content, fenced.layout)
  expect(await readPromptContext($)).toBe(markForAgent(describeNotLive(fenced.names, 'every write of the working agreement')))
})

for (const marker of listLive()) {
  // contract: with the marker reading live (a live state or no marker), the guarded commands, an ordinary command and the prompt are answered exactly as with no marker file, nothing names devkit-switch status, and a flow declares
  test(`a copy whose marker reads ${marker.name} behaves as without the check`, async ($, on) => {
    const world = createWorld(on, { branch: 'feat' }, { session: noFlow })
    await startSession($)
    /**
     * Drives the sample calls and collects their answers.
     * @returns The answers.
     */
    const sample = async (): Promise<string[]> => [
      ...await Promise.all([...guardedCommands, 'ls'].map(async command => (await $.tool.call({ tool: 'Bash', command })).deny ?? 'passed')),
      await readPromptContext($),
    ]
    world.files.delete(markerFile)
    const without = await sample()
    placeMarker(world, marker.content)
    const withMarker = await sample()
    expect(withMarker).toEqual(without)
    for (const text of withMarker) expect(text).not.toContain(status)
    const declared = await declareFlow($, 'small-feature', [1])
    expect(declared.deny ?? declared.text ?? String(declared.result ?? '')).not.toContain(status)
    expect(declared.isError ?? false).toBe(false)
  })
}

for (const [name, options, file, reading] of [
  ['does not exist', {}, null, { kind: 'live' }],
  ['does not exist while / cannot be listed', { listFails: (path: string) => path === '/' }, null, unproven],
  ['exists but cannot be listed', { listFails: (path: string) => path.startsWith(firstLevelRoot) }, `${firstLevelRoot}/app`, unproven],
] as const) {
  // contract: a project root right under / that does not exist holds no marker, proven by the listing of /, so the copy is live; one that / lists, or while / itself cannot be listed, proves nothing and reads unreadable
  test(`a project root right under / that ${name} reads ${reading.kind}`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, { isMissingListFailed: true, ...options })
    if (file) world.files.set(file, '')
    await world.ready
    expect(await readLiveCopy({ ...createTestPort(world), readProjectRoot: async () => firstLevelRoot })).toEqual(reading)
  })
}
