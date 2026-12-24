import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { argv } from '../support/run'
import { createWorld } from '../support/world'

for (const script of ['./check | head', './check; true', './check || true', './check &', './check > out.log', 'if ./check; then :; fi', '[ -f a ]', 'test -f a', 'echo $(./check)', 'echo `./check`', './a && ./b', 'cd x && ./a && ./b', 'cd x && ./a | grep fail']) {
  test(`run refuses a shell wrapper that can mask the test's exit status: ${script}`, async ($, on) => {
    const { sessions } = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
    const result = await $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['bash', '-c', script] })
    expect(result.result).toContain('Refused')
    expect(result.result).toContain('names the run\'s log file — filter the output by reading that log, never through a pipe')
    expect(sessions.get('sid')?.units[0]?.runs ?? []).toEqual([])
  })
}

for (const command of [['sh', '-c', 'cd sub/pkg && claude plugin test .'], ['bash', '-c', './check'], ['bats', 'test/a.bats']]) {
  test(`run records a direct command or one cd prefix: ${JSON.stringify(command)}`, async ($, on) => {
    const { sessions } = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
    expect((await $.tool.call({ tool: 'mcp__working-agreement__run', argv: command })).result).toContain('red recorded')
    expect(sessions.get('sid')?.units[0]?.runs.map(run => run.argv)).toEqual([command])
  })
}

// contract: a run whose command passes lists no failing test lines, though its output holds a not ok line
test('a passing run lists no failing test lines', async ($, on) => {
  const output = ['not ok 1 flaky on its first run', 'ok 1 flaky on its first run', 'Flaky test: a.test.bats › flaky on its first run (first run: timeout)'].join('\n')
  createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 0, spawnOutput: output })
  const result = String((await $.tool.call({ tool: 'mcp__working-agreement__run', argv })).result)
  expect(result).not.toContain('failing test lines')
})

test('the run result lists failing test lines that precede the output tail', async ($, on) => {
  const output = ['not ok 1 early bats failure', '(fail) early bun failure', ...Array.from({ length: 100 }, (_, index) => `(pass) case ${index}`)].join('\n')
  createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 1, spawnOutput: output })
  const result = await $.tool.call({ tool: 'mcp__working-agreement__run', argv })
  expect(result.result).toContain('not ok 1 early bats failure')
  expect(result.result).toContain('(fail) early bun failure')
  expect(result.result).toContain('(pass) case 99')
  expect(result.result).not.toContain('(pass) case 0\n')
})
