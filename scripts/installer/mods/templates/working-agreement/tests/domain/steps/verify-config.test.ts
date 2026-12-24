import { expect } from 'claude-code/testing'
import { test } from '../../support/kit'
import { approvalCommand, verifyFile, verifyId } from '../../support/builders'
import { approveVerify, readCurrentStep, readFlowStatus, readPromptContext, runFlowCommand } from '../../support/helpers'
import { createWorld } from '../../support/world'
import type { Options } from '../../support/world'
import { changed, config } from '../../support/verify-step'
import { facts } from '../../../hooks/domain/facts'

test('Verify stays present without config and proposes an argv config for approval', async ($, on) => {
  createWorld(on, { ...changed }, {})
  expect(await readCurrentStep($)).toBe('Verify')
  expect(await readFlowStatus($)).toContain('no verify command configured')
  const instruction = await readPromptContext($)
  expect(instruction).toContain('rules mapping path globs to the targeted check each change needs')
  expect(instruction).toContain('never the full suite, which CI runs')
  expect(instruction).toContain('strict keys (always, rules, timeoutMinutes, waitForCiLabels, issues, $schema)')
  expect(instruction).toContain('then stop and ask the user to approve it from their own terminal')
})

for (const [file, path] of [
  ['{', '$'], ['[]', '$'], ['{"verify":["x"]}', 'verify'], ['{"full":["ci/**"]}', 'full'], ['{"oops":1}', 'oops'],
  ['{"always":[[""]]}', 'always[0][0]'], ['{"always":[[]]}', 'always[0]'], ['{"always":{}}', 'always'], ['{"rules":{}}', 'rules'],
  ['{"rules":[{"paths":["docs/**",":x"],"run":["x"]}]}', 'rules[0].paths[1]'],
  ['{"rules":[{"paths":["/root"],"run":["x"]}]}', 'rules[0].paths[0]'], ['{"rules":[{"paths":["a..b"],"run":["x"]}]}', 'rules[0].paths[0]'],
  ['{"rules":[{"paths":["a\\\\b"],"run":["x"]}]}', 'rules[0].paths[0]'],
  ['{"rules":[{"paths":[],"run":[""]}]}', 'rules[0].run[0]'],
  ['{"rules":[{"paths":[],"run":["x"],"extra":1}]}', 'rules[0].extra'],
  ['{"rules":[{"paths":[],"run":["x"],"stage":"merge"}]}', 'rules[0].stage'], ['{"rules":[{"paths":[],"run":["x"],"stage":null}]}', 'rules[0].stage'],
  ['{"timeoutMinutes":0}', 'timeoutMinutes'], ['{"timeoutMinutes":1e999}', 'timeoutMinutes'], ['{"timeoutMinutes":null}', 'timeoutMinutes'],
  ['{"waitForCiLabels":"home"}', 'waitForCiLabels'], ['{"waitForCiLabels":[""]}', 'waitForCiLabels'],
]) {
  test(`invalid config names its JSON path: ${file}`, async ($, on) => {
    const world = createWorld(on, { ...changed }, { approvedConfig: file!, verifyFile: file })
    const result = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
    expect(result.result).toContain(`${path}:`)
    expect(result.isError).not.toBe(true)
    expect(world.sessions.get('sid')?.units[0]?.verifyRuns).toEqual([])
    expect(await readCurrentStep($)).toBe('Verify')
  })
}

test('a retired field names the config file and the remedy', async ($, on) => {
  const file = '{"full":["ci/**"]}'
  createWorld(on, { ...changed }, { approvedConfig: file, verifyFile: file })
  const result = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(result.result).toContain('full: retired field in .claude/working-agreement.json')
  expect(result.result).toContain('regenerate the config, or move per-change checks into rules')
})

// contract: a Verify on a config the user has not approved starts by saying so and ends by sending the agent to the user, and /flow approve verify, with or without an id, only shows the config and the terminal command that approves it: Verify passes once that command ran
test('/flow approve verify, with or without an id, only shows every argv and glob and the terminal command that approves the config', async ($, on) => {
  const file = JSON.stringify(config)
  const world = createWorld(on, { ...changed }, { verifyFile: file })
  const refused = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(refused.result).toContain('the user approves it from their own terminal, never from a session: bash ')
  // why: a hook around Verify adds its own words after an answer that starts so.
  expect(refused.result).toMatch(/^Config not approved\. [\s\S]*End your turn and ask the user to run it\.$/)
  for (const args of ['approve verify', `approve verify ${verifyId(file)}`, 'approve verify deadbee']) {
    const preview = (await runFlowCommand($, args)).text
    expect(preview).toContain('src/**')
    expect(preview).toContain('Approve it from your own terminal, never from a session: bash ')
    expect(preview).toContain(approvalCommand(file))
  }
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Config not approved')
  approveVerify(world, file)
  expect((await runFlowCommand($, 'approve verify')).text).toContain('It is approved for this clone.')
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
})

test('a rule selection is ordered, deduplicated, and runs only the matching rules', async ($, on) => {
  const file = JSON.stringify(config)
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, { verifyFile: file })
  approveVerify(world, file)
  const result = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(result.result).toContain('Selection: rules docs/**')
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.commands).toEqual([['lint'], ['docs'], ['second']])
  expect(await readCurrentStep($)).toBe('Commit')
  expect(await readFlowStatus($)).toContain('✓ Verify')
})

test('an unknown rule stage names the rule and the allowed stages', async ($, on) => {
  const file = '{"rules":[{"paths":["docs/**"],"run":["x"]},{"paths":["docs/**"],"run":["y"],"stage":"merge"}]}'
  createWorld(on, { ...changed }, { approvedConfig: file, verifyFile: file })
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('rules[1].stage: expected unit, gate or both, got "merge"')
})

test('a unit Verify runs the unit and both rules and names the gate rules it leaves to the gate', async ($, on) => {
  const file = JSON.stringify({ always: [['lint']], rules: [{ paths: ['docs/**'], run: ['gate-only'], stage: 'gate' },
    { paths: ['docs/**'], run: ['unit-only'], stage: 'unit' }, { paths: ['docs/**'], run: ['both'], stage: 'both' }, { paths: ['docs/**'], run: ['default'] }] })
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, { verifyFile: file })
  approveVerify(world, file)
  const result = await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(result.result).toContain('Selection: rules docs/** · unit stage · left to the gate: gate-only.')
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]).toEqual(expect.objectContaining({ commands: [['lint'], ['unit-only'], ['both'], ['default']], stage: 'unit' }))
  expect(await readFlowStatus($)).toContain('Selection   lint · unit-only · both · default · rules `docs/**` · unit stage · left to the gate: gate-only')
})

test('a change only gate rules match runs only always at the unit and is not left to CI', async ($, on) => {
  const file = JSON.stringify({ always: [['lint']], rules: [{ paths: ['docs/**'], run: ['gate-only'], stage: 'gate' }] })
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, { verifyFile: file })
  approveVerify(world, file)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Selection: no rule of this stage · unit stage · left to the gate: gate-only.')
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.commands).toEqual([['lint']])
  expect(await readFlowStatus($)).not.toContain(facts.leftToCi)
})

// contract: a change no rule matches still runs always, so its selection never says no local check was selected
test('a change no rule matches runs always and says only always ran, never that no local check was selected', async ($, on) => {
  const file = JSON.stringify({ always: [['lint']], rules: [{ paths: ['docs/**'], run: ['docs'] }] })
  const world = createWorld(on, { ...changed, changed: ['src/a.ts'] }, { verifyFile: file })
  approveVerify(world, file)
  const result = String((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result)
  expect(result).toContain('Selection: no rule matched, so only always runs; targeted checks are left to CI · unit stage.')
  expect(result).not.toContain(facts.leftToCi)
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.commands).toEqual([['lint']])
  expect(await readFlowStatus($)).not.toContain(facts.leftToCi)
})

test('rules sharing a runner run it once with every path', async ($, on) => {
  const rules = [{ paths: ['docs/**'], run: ['t/bats.sh', 'mods'] }, { paths: ['docs/**'], run: ['sh', '-c', 'a'] },
    { paths: ['docs/**'], run: ['t/bats.sh', 'conventions'] }, { paths: ['docs/**'], run: ['t/bats.sh', 'mods/one.bats', 'mods'] },
    { paths: ['docs/**'], run: ['sh', '-c', 'b'] }, { paths: ['docs/**'], run: ['t/bats.sh', '--keep'] }]
  const merged = JSON.stringify({ rules })
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, { verifyFile: merged })
  approveVerify(world, merged)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.commands)
    .toEqual([['t/bats.sh', 'mods', 'conventions'], ['sh', '-c', 'a'], ['sh', '-c', 'b'], ['t/bats.sh', '--keep']])
})

test('a bare runner absorbs the same runner with paths', async ($, on) => {
  const bare = JSON.stringify({ always: [['t/bats.sh', 'mods']], rules: [{ paths: ['docs/**'], run: ['t/bats.sh'] }] })
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, { verifyFile: bare })
  approveVerify(world, bare)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.commands).toEqual([['t/bats.sh']])
})

test('a rule-selected pass stays done after the session moves into a subdirectory', async ($, on) => {
  const file = JSON.stringify(config)
  const options: Options = { verifyFile: file }
  const world = createWorld(on, { ...changed, changed: ['docs/a.md'] }, options)
  approveVerify(world, file)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  options.cwd = '/repo/docs'
  const status = await readFlowStatus($)
  expect(status).toContain('✓ Verify')
  expect(status).not.toContain('not run on this tree')
})

test('a change no rule selects passes with nothing run, left to CI, and accepts schema metadata and fractional timeouts', async ($, on) => {
  const file = JSON.stringify({ $schema: 'schema.json', rules: [{ paths: ['nothing/**'], run: ['never'] }], timeoutMinutes: 0.5 })
  const world = createWorld(on, { ...changed }, { verifyFile: file })
  approveVerify(world, file)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain(`Verify passed on tree one: no command run. Selection: ${facts.leftToCi} · unit stage.`)
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.commands).toEqual([])
  expect(await readCurrentStep($)).toBe('Commit')
  expect(await readFlowStatus($)).toContain(facts.leftToCi)
})

test('a unit with no common base selects no rule and is left to CI', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', graph: {
    commits: { m: { parents: [], files: {} }, f: { parents: [], files: { code: 'changed' } } },
    refs: { main: 'm', 'origin/main': 'm', feat: 'f' },
  } }, { verifyFile })
  approveVerify(world)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain(`Selection: no rule matched, so only always runs; targeted checks are left to CI`)
  expect(world.sessions.get('sid')?.units[0]?.verifyRuns[0]?.base).toBeNull()
})
