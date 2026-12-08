import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Graph } from '../support/world'

/** What the refusal names as the rewrite that lets the judge resolve `main`. */
const rewrite = '`git -C <absolute directory> checkout main` lets the judge resolve `main`'

// why: each line the judge cannot place in a known directory, with the cause its refusal names.
const refused = [
  ['cd ~/repo && git checkout main', 'the judge cannot verify what `~/repo` names'],
  ['git -C ~/repo checkout main', 'the judge cannot verify what `~/repo` names'],
  ['cd "$X" && git checkout main', 'the judge cannot verify what `$X` names'],
  ['cd repo* && git checkout main', 'the judge cannot verify what `repo*` names'],
  ['cd && git checkout main', '`cd` with no directory goes to HOME, which the judge cannot verify'],
  ['git --git-dir=/x/.git checkout main', 'the judge reads a repository only by its directory, not by `--git-dir=/x/.git`'],
  ['cd - && git checkout main', 'the judge does not track the directory stack'],
  ['pushd /a && popd && git checkout main', 'the judge does not track the directory stack'],
] as const

// why: forms whose directory the judge must not guess, from quoting, a variable, an assignment of HOME or another user's home.
const stillRefused = ['cd ~""/repo && git checkout main', 'cd ~/$X && git checkout main', 'HOME=/x; cd ~/r && git checkout main', 'cd ~other/repo && git checkout main'] as const

/** A repository where `main` is a branch, and a clone at /tmp/clone holding the same history. */
const graph = (): Graph => ({ commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a' } })

/**
 * Arranges a session with no flow on `feat`, with a clone at /tmp/clone.
 * @param on - The hook registrar.
 */
function arrange(on: Parameters<typeof createWorld>[0]): void {
  createWorld(on, { branch: 'feat', graph: graph() }, { session: noFlow, repositories: { '/tmp/clone': { common: '/tmp/clone/.git', branch: 'main' } } })
}

/**
 * Runs a Bash command and returns its deny.
 * @param $ - The engine.
 * @param command - The command.
 * @returns The deny reason, or undefined when the command ran.
 */
const bash = async ($: Engine, command: string): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command })).deny

// contract: the git -C rewrite quotes an operand holding shell metacharacters, so the suggested line runs one git command
test('the git -C rewrite quotes an operand with metacharacters', async ($, on) => {
  arrange(on)
  expect(await bash($, `cd ~/repo && git checkout 'topic;id'`)).toContain(`\`git -C <absolute directory> checkout 'topic;id'\``)
})

for (const [command, cause] of refused) {
  // contract: a git checkout in a directory that is not a literal is refused naming its cause and the git -C rewrite, never a resolved path
  test(`${command} is refused naming its cause and the git -C rewrite`, async ($, on) => {
    arrange(on)
    const deny = await bash($, command)
    expect(deny).toContain(cause)
    expect(deny).toContain(rewrite)
    expect(deny).not.toContain('/root')
  })
}

// contract: the rewrite every refusal suggests passes the judge once an absolute directory where main is a branch fills it in
test('the suggested git -C rewrite passes with an absolute directory', async ($, on) => {
  arrange(on)
  expect(await bash($, 'git -C /tmp/clone checkout main')).toBeUndefined()
})

for (const command of ['cd /tmp/clone && git checkout main', 'git -C /tmp/clone checkout main']) {
  // contract: a checkout in a literal absolute directory where main is a branch still passes
  test(`${command} passes`, async ($, on) => {
    arrange(on)
    expect(await bash($, command)).toBeUndefined()
  })
}

for (const command of stillRefused) {
  // contract: a tilde the judge cannot prove stays refused: nothing is expanded
  test(`${command} stays refused`, async ($, on) => {
    arrange(on)
    expect(await bash($, command)).toContain(rewrite)
  })
}
