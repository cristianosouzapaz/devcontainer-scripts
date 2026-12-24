import type { PromptOrigin } from 'claude-code'
import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { coordinator, guarded, noFlow } from '../support/builders'
import { runFlowCommand } from '../support/helpers'
import { createWorld, scopeFile } from '../support/world'

const agentOrigins: PromptOrigin[] = [{ kind: 'peer' }, { kind: 'peer-send-message' }, { kind: 'projects-relay' }, { kind: 'coordinator' },
  { kind: 'channel', server: 'slack' }, { kind: 'plugin', name: 'other' }, { kind: 'sdk' }, { kind: 'scheduled-trigger' }, { kind: 'task-notification' },
  { kind: 'observer' }, { kind: 'unclassified' } as PromptOrigin]

for (const allowRemoteCommands of [false, undefined] as const) {
  // contract: with allowRemoteCommands off or unset, a Remote Control /flow delegate is refused with the Remote Control reason
  test(`a bridge /flow delegate is refused while allowRemoteCommands is ${String(allowRemoteCommands)}`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { allowRemoteCommands })
    const { text } = await runFlowCommand($, 'delegate #4', { kind: 'bridge' })
    expect(text).toContain('/flow delegate arrived through Remote Control, which is off: run it at the local terminal, or enable working-agreement.allowRemoteCommands there.')
  })
}

// contract: when op 8 answers that allowRemoteCommands is unknown, a Remote Control /flow delegate is refused as off, and the refusal says the read failed
test('a bridge /flow delegate is refused, naming the failed read, while allowRemoteCommands is unreadable', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { allowRemoteCommands: 'unreadable' })
  const { text } = await runFlowCommand($, 'delegate #4', { kind: 'bridge' })
  expect(text).toContain('/flow delegate arrived through Remote Control: working-agreement.allowRemoteCommands could not be read, so it counts as off.')
})

// contract: with allowRemoteCommands on, a Remote Control /flow delegate in a coordinator session changes the scope and says it came through Remote Control
test('a bridge /flow delegate is accepted in a coordinator session while allowRemoteCommands is on', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded(), allowRemoteCommands: true })
  const { text } = await runFlowCommand($, 'delegate #4', { kind: 'bridge' })
  expect(text).toContain('Delegating #4')
  expect(text).toEndWith('(via Remote Control)')
  expect(JSON.parse(world.files.get(scopeFile('sid')) ?? '{}')).toMatchObject({ issues: [4] })
})

for (const allowRemoteCommands of [false, true]) {
  // contract: an agent or relay origin is refused /flow delegate whatever op 8 answers for allowRemoteCommands, and the refusal names it
  test(`agent origins are refused /flow delegate while allowRemoteCommands is ${String(allowRemoteCommands)}`, async ($, on) => {
    createWorld(on, { branch: 'feature' }, { session: noFlow, allowRemoteCommands })
    for (const origin of agentOrigins) {
      const { text } = await runFlowCommand($, 'delegate #4', origin)
      expect(text, origin.kind).toContain(`/flow delegate is the user's to run at the local terminal; it arrived from origin ${origin.kind}`)
    }
  })
}
