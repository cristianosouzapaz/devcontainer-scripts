import { expect } from 'claude-code/testing'
import { coreFlowSubcommands } from '../../hooks/domain/flow-subcommands'
import { diagnoseRuns } from '../support/builders'
import { become, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld, records } from '../support/world'

const mainSocket = '/h/herdr.sock'
const probeSocket = '/h/sessions/probe-7/herdr.sock'
/** Every `/flow` subcommand only the user runs: the core's, and the delegation layer's, which the core's guard refuses as subcommands it does not know. */
const humanOnlyFlowCommands = [...coreFlowSubcommands.humanOnly, 'coordinate', 'delegate', 'retire']

const setupCommands = ['/flow coordinate', '/flow delegate 9', '/flow delegate triage 9']

// contract: the user's own typed /flow skip in the unit's prompt keeps its composer path
test('the user\'s typed /flow skip still applies from the unit\'s prompt', async ($, on) => {
  createWorld(on, { branch: 'fix/3-bug' }, { session: { flow: 'fix', issues: [3], info: { 3: { title: 'bug', labels: ['ready-for-agent'] } } }, unit: { runs: [diagnoseRuns[0]!] } })
  expect((await runFlowCommand($, 'skip diagnose no command reproduces it')).text).toContain('Skipped Diagnose')
})

// contract: no agent types any of the user's /flow subcommands into a pane or a prompt through herdr, in a unit's session or in one with no record
test('herdr typing of every human-only /flow subcommand is denied', async ($, on) => {
  const world = createWorld(on, { branch: 'fix/3-bug' })
  for (const session of ['sid', 'other']) {
    become(world, session)
    for (const subcommand of humanOnlyFlowCommands) {
      for (const command of [`herdr agent prompt issue-3 "/flow ${subcommand} x"`, `herdr pane send-text w1:p2 '/flow ${subcommand} x'`]) {
        expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain(`/flow ${subcommand} is the user's alone`)
      }
    }
  }
})

// contract: an agent typing through herdr a /flow subcommand the core does not know, outside a probe session, is denied
test('herdr typing of a /flow subcommand the core does not know is denied', async ($, on) => {
  createWorld(on, { branch: 'fix/3-bug' })
  for (const subcommand of ['frobnicate', 'report']) {
    expect((await $.tool.call({ tool: 'Bash', command: `herdr agent prompt issue-3 "/flow ${subcommand}"` })).deny).toContain(`/flow ${subcommand} is the user's alone`)
  }
})

/**
 * Builds a unit's session inside herdr, on a socket.
 * @param on - The test's hook registration.
 * @param socket - The caller's own HERDR_SOCKET_PATH.
 */
function arrangeInHerdr(on: Parameters<typeof createWorld>[0], socket: string): void {
  createWorld(on, { branch: 'fix/3-bug' }, { herdrEnv: { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: socket } })
}

// contract: an agent may type /flow coordinate or /flow delegate into a pane's agent prompt of an explicit probe-* herdr session that is not its own
test('herdr agent prompt of /flow coordinate or delegate into another probe-* session is allowed', async ($, on) => {
  arrangeInHerdr(on, mainSocket)
  for (const text of setupCommands) {
    for (const command of [`herdr --session probe-7 agent prompt w1:p1 "${text}"`, `herdr --session=probe-7 agent prompt w1:p1 '${text}'`,
      `HERDR_SOCKET_PATH=${probeSocket} herdr agent prompt w1:p1 "${text}"`]) {
      expect((await $.tool.call({ tool: 'Bash', command })).deny ?? '').not.toContain('is the user\'s alone')
    }
  }
})

// contract: the probe setup commands stay denied into the default session, the caller's own socket, or a target named only inside the typed text
test('herdr agent prompt of /flow coordinate or delegate stays denied outside another probe-* session', async ($, on) => {
  arrangeInHerdr(on, probeSocket)
  for (const text of setupCommands) {
    for (const command of [`herdr agent prompt w1:p1 "${text}"`, `herdr --session default agent prompt w1:p1 "${text}"`,
      `herdr --session probe-7 agent prompt w1:p1 "${text}"`, `HERDR_SOCKET_PATH=${probeSocket} herdr agent prompt w1:p1 "${text}"`,
      `HERDR_SOCKET_PATH=/h/sessions/probe-8/../../herdr.sock herdr agent prompt w1:p1 "${text}"`,
      `herdr agent prompt w1:p1 "${text} --session probe-8"`, `herdr --session probe-8 pane list; herdr agent prompt w1:p1 "${text}"`,
      `herdr --session probe-8 pane send-text w1:p1 "${text}"`]) {
      expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('is the user\'s alone')
    }
  }
})

// contract: every human-only /flow subcommand of the core stays denied into a probe-* session, alone or beside a setup command
test('herdr typing of a step /flow subcommand into a probe-* session is denied', async ($, on) => {
  arrangeInHerdr(on, mainSocket)
  for (const subcommand of coreFlowSubcommands.humanOnly) {
    for (const command of [`herdr --session probe-7 agent prompt w1:p1 "/flow ${subcommand} x"`,
      `herdr --session probe-7 agent prompt w1:p1 "/flow coordinate /flow ${subcommand} x"`]) {
      expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain(`/flow ${subcommand} is the user's alone`)
    }
  }
})

// contract: herdr api calls and a herdr workspace started with a command are denied when they carry a human-only /flow subcommand, probes included
test('herdr api and herdr workspace create forms carrying a /flow subcommand are denied', async ($, on) => {
  arrangeInHerdr(on, mainSocket)
  for (const command of ['herdr api snapshot "/flow approve x"', 'herdr workspace create --cwd /w -- claude "/flow approve x"',
    'herdr --session probe-7 workspace create --cwd /w -- claude "/flow coordinate"', 'herdr --session probe-7 api snapshot \'/flow delegate 9\'']) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('is the user\'s alone')
  }
})

// contract: a Bash command that writes anywhere under the records directory is denied, not only under the mailbox
test('Bash writes under the records directory are denied', async ($, on) => {
  createWorld(on, { branch: 'fix/3-bug' })
  for (const command of [`rm ${records}/dd/1.json`, `echo x > ${records}/spawn/3.json`]) {
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('are written only by the mod')
  }
  expect((await $.tool.call({ tool: 'Bash', command: `cat ${records}/spawn/3.json` })).deny ?? '').not.toContain('written only by the mod')
})
