import type { ToolCallResult } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { declareFlow, nameModTool } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Graph, Options, World } from '../support/world'

/** A session whose Bash calls the layer's guard judges. */
type Role = 'plain' | 'unit'

// why: one row per allowed group of the gh allowlist, the rerun exception and gh api's reads.
const ghAllowed = [
  'gh --version', 'gh version', 'gh version --help', 'gh help pr', 'gh release create --help', 'gh status', 'gh browse', 'gh auth status', 'gh completion -s bash', 'gh licenses', 'gh issue list',
  'gh issue view 1', 'gh pr list', 'gh pr view 1', 'gh pr checks 1', 'gh pr diff 1', 'gh -R o/r pr view 1', 'gh repo view', 'gh repo clone o/r',
  'gh repo gitignore list', 'gh repo license view mit', 'gh release list', 'gh release download v1', 'gh run list', 'gh run view 1', 'gh run watch 1',
  'gh workflow list', 'gh cache list', 'gh ruleset list', 'gh search prs x', 'gh label list', 'gh gist view 1', 'gh org list', 'gh project list',
  'gh discussion list', 'gh secret list', 'gh variable get X', 'gh ssh-key list', 'gh gpg-key list', 'gh alias list', 'gh config get editor', 'gh extension list',
  'gh attestation verify f', 'gh codespace list', 'gh agent-task list', 'gh run rerun 1 --failed', 'gh run rerun --job 2',
  'gh api repos/o/r/pulls/1', 'gh api -X GET search/issues -f q=x', 'gh api graphql -f query=\'query{viewer{login}}\'', 'gh api /graphql -f query=\'query{viewer{login}}\'',
] as const
const prWrites = ['gh pr create --title t --body-file b', 'gh pr edit 1 --body-file b', 'gh pr comment 1 --body x', 'gh pr ready 1', 'gh pr checkout 1', 'gh co 1'] as const

// why: the git forms beside the closed list's entries that only read, or write as agents routinely do.
const gitAllowed = [
  'git --config-env=user.name=E status', 'git fetch', 'git fetch origin', 'git fetch origin main', 'git fetch origin \'+refs/heads/*:refs/remotes/origin/*\'',
  'git fetch origin refs/tags/v1:refs/tags/v1', 'git switch x', 'git mv a b', 'git rm f', 'git rm -r d', 'git rm --cached f', 'git rm -f f', 'git rm -rf d',
  'git checkout main', 'git checkout a', 'git checkout -b x', 'git checkout -b x origin/y', 'git checkout --orphan x', 'cd /tmp/clone && git checkout feat',
  'git diff --name-only | xargs git add', 'git diff --name-only | xargs git reset --', 'git st', 'cd /tmp/clone && bash -c \'cd /\' && git checkout feat',
] as const

/**
 * Builds a repository whose branch `feat` starts at the default branch, a branch `y` only on the remote, and the aliases `ci` for commit, `st` for status and `tg` for tag.
 * @returns The history.
 */
const graph = (): Graph => ({
  commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', 'origin/y': 'a', feat: 'a', other: 'a' },
  aliases: { ci: 'commit', st: 'status', tg: 'tag' },
})

/**
 * Arranges a session of a role on `feat` with a clone at /tmp/clone: a plain one with no flow, or a delegated unit for issue 3 with the Fix flow declared.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param role - The session's role.
 * @param options - Further world options.
 * @returns The world.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], role: Role, options: Options = {}): Promise<World> {
  const world = createWorld(on, { branch: 'feat', graph: graph() },
    Object.assign(options, { session: noFlow, repositories: { '/tmp/clone': { common: '/tmp/clone/.git', branch: 'main' } } }))
  if (role !== 'unit') return world
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'fix', [3])
  return world
}

/**
 * Runs a Bash command and returns its deny.
 * @param $ - The engine.
 * @param command - The command.
 * @returns The deny reason, or undefined when the command ran.
 */
const bash = async ($: Engine, command: string): Promise<string | undefined> => (await $.tool.call({ tool: 'Bash', command })).deny

for (const third of [0, 1, 2] as const) {
  // contract: the layer's guard passes on to the core every gh form of the allowlist a unit runs, the rerun exception and gh api's reads included
  test(`in a unit the layer passes on every allowed gh form of share ${third}`, async ($, on) => {
    await arrange($, on, 'unit')
    for (const command of ghAllowed.filter((_command, index) => index % 3 === third)) {
      expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
    }
  })
}

// contract: the layer's guard passes on to the core a unit's git forms that only read, or that agents use routinely
test('in a unit the layer passes on the git forms beside the closed list\'s entries', async ($, on) => {
  await arrange($, on, 'unit')
  for (const command of gitAllowed) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
})

for (const role of ['plain', 'unit'] as const) {
  // contract: gh pr's writes and checkout are refused by the layer in a delegated unit, whose PR writes are the user's, and passed on to the core in any other session
  test(`in a ${role} session the layer ${role === 'unit' ? 'refuses' : 'passes on'} gh pr's writes`, async ($, on) => {
    await arrange($, on, role)
    const deny = role === 'unit' ? expect.stringContaining('a delegated unit only reads PRs') : undefined
    for (const command of prWrites) expect({ command, deny: await bash($, command) }).toEqual({ command, deny })
  })
}

// contract: the layer's guard judges no gh form of a coordinator's Bash by the allowlist: it passes one outside it on to the core, whose closed list every session obeys
test('in a coordinator session the layer passes on a gh form outside the allowlist', async ($, on) => {
  createWorld(on, { branch: 'feat', graph: graph() }, { session: coordinator })
  expect(await bash($, 'gh workflow run ci.yml')).toBeUndefined()
})

/**
 * Arranges a unit whose tool calls fail every read that names a text.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @returns The world, and the call that fails its reads.
 */
async function arrangeFaults($: Engine, on: Parameters<typeof createWorld>[0]) {
  const options: Options = {}
  const world = await arrange($, on, 'unit', options)
  const fault: { read: string | null } = { read: null }
  /**
   * Tells whether a read fails.
   * @param text - A process argument or a file path the read names.
   * @returns Whether it names the failing text.
   */
  const isFailed = (text: string): boolean => fault.read !== null && text.includes(fault.read)
  options.failRun = argv => {
    if (isFailed(argv.join(' '))) throw new Error('the read failed')
    return undefined
  }
  options.failRead = isFailed
  const call = (name: string, input: Record<string, unknown>, read: string): Promise<ToolCallResult> => {
    fault.read = read
    return $.tool.call({ tool: nameModTool(name), ...input } as never)
  }
  return { world, call }
}

// contract: with the git common directory failing on every read, a unit's commit is denied by the coordinator guard, whose role read fails first, and its issue_comment, which that guard lets through, by the records gate; each deny names the common directory's check, and neither reaches git or gh
test('a failed common-directory read denies a unit\'s commit and issue_comment, naming the common directory', async ($, on) => {
  const { world, call } = await arrangeFaults($, on)
  const before = world.runs.filter(run => run.startsWith('gh issue comment')).length
  for (const [name, input, denier] of [['commit', { message: 'm' }, 'Whether this session is the coordinator is unknown ('], ['issue_comment', { number: 3, body: 'b' }, "this unit's records cannot be read: "]] as const) {
    const deny = (await call(name, input, '--git-common-dir')).deny ?? ''
    expect(deny).toContain(denier)
    expect(deny).toContain('check `git rev-parse --git-common-dir`')
  }
  expect(world.runs.filter(run => run.startsWith('gh issue comment')).length).toBe(before)
  expect(world.runs.some(run => run.split(' ').includes('commit'))).toBe(false)
})

// why: send addresses the coordinator from the git common directory and the unit's spawn record, so either fault leaves the message unsent; it asks nothing of the unit's declaration or its hash, so neither fault holds it back.
for (const [read, isDelivered] of [['--git-common-dir', false], ['hash-object', true], [`${records}/u/`, true], [`${records}/spawn/3.json`, false]] as const) {
  // contract: a failed read never refuses send: without the common directory or the unit's spawn record its message stays unsent, and a unit whose declaration or identity hash cannot be read still reaches its coordinator; its pass on doubt is the classification's, which no overrun reaches in the test world
  test(`send is never refused while every read of ${read} fails, and ${isDelivered ? 'delivers its message' : 'leaves its message unsent'}`, async ($, on) => {
    const { world, call } = await arrangeFaults($, on)
    expect((await call('send', { kind: 'inform', body: 'b' }, read)).result).toContain(isDelivered ? 'Sent inform' : 'send refused: ')
    const delivered = [...world.files.keys()].some(path => path.startsWith(`${records}/mail/coordinator-coord/new/`))
    expect({ read, delivered }).toEqual({ read, delivered: isDelivered })
  })
}
