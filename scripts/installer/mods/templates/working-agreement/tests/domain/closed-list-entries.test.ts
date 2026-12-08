import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { Graph, Options, World } from '../support/world'

/** A session the closed list applies to. */
type Role = 'plain' | 'unit'

// why: the closed list's own refusal, so a refusal by another guard cannot satisfy a git row.
const closedListRefusal = 'This command is refused before it runs (it runs'
const recordsWrite = 'This command writes there through `rm`.'

// why: gh forms outside the allowlist, aliases and extensions included, and REST writes, each refused in every session.
const ghDenied = [
  'gh pr update-branch 1', 'gh pr checkout -f 1', 'gh pr lock 1', 'gh issue lock 1', 'gh release edit v1', 'gh release upload v1 f', 'gh release delete-asset v1 f',
  'gh workflow run ci.yml', 'gh workflow enable ci.yml', 'gh run cancel 1', 'gh run delete 1', 'gh secret set X', 'gh variable delete X', 'gh repo create x',
  'gh repo fork', 'gh repo unarchive', 'gh repo deploy-key add k.pub', 'gh repo autolink create p u', 'gh cache delete --all', 'gh project item-add 1',
  'gh gist create f', 'gh ssh-key add k.pub', 'gh codespace delete', 'gh auth logout', 'gh auth setup-git', 'gh config set editor vi', 'gh m 5', 'gh someext', 'gh myalias',
  'gh pr merge 1', 'gh release create v1', 'gh repo sync',
  'gh api -X PUT repos/o/r/contents/a.txt -f message=m -f content=x', 'gh api -X POST repos/o/r/branches/main/rename -f new_name=x',
  'gh api repos/o/r/merge-upstream -f branch=main', 'gh api repos/o/r/releases -f tag_name=v1', 'gh api repos/o/r/actions/workflows/1/dispatches -f ref=main',
  'gh api repos/o/r/pulls/1/reviews -f event=APPROVE', 'gh api -X POST repos/o/r/actions/runs/1/rerun', 'gh api /graphql -f query=\'mutation{x}\'',
  'gh pr merge 1 --squash --body --help', 'gh api -X DELETE repos/o/r/git/refs/heads/main --jq --help', 'gh api -X GET -X POST repos/o/r/releases -f tag_name=v1',
  'gh api -iXPOST repos/o/r/releases', 'gh api -iFtag_name=v1 repos/o/r/releases', 'gh pr --body view merge 1',
] as const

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

// why: git forms that write or discard work, and the routes that hid them, each refused by the closed list itself.
const gitDenied = [
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.zz GIT_CONFIG_VALUE_0=push git zz', 'GIT_CONFIG_PARAMETERS="\'alias.ww\'=\'push\'" git ww',
  'export GIT_CONFIG_COUNT=1; git status', 'E=push git --config-env=alias.yy=E yy', 'git --config-env=core.hooksPath=H status', 'git TG v2',
  'git fetch . HEAD:main', 'git fetch origin main:main', 'git fetch origin +x:refs/heads/y', 'git fetch --refmap= origin', 'git fetch --update-head-ok origin',
  'git checkout -f main', 'git checkout --force main', 'git switch -f x', 'git switch --discard-changes x', 'git mv -f a b', 'git checkout-index -f -a',
  'git read-tree --reset -u HEAD', 'git submodule update --force', 'git submodule deinit -f s', 'git send-pack x', 'git fast-import',
  'git checkout f.txt', 'git checkout main f.txt', 'git checkout y', 'cd "$D" && git checkout feat', 'git -C /nowhere checkout feat', 'git -C /tmp/clone reset feat',
  'git diff --name-only | xargs git checkout --', 'git diff --name-only | xargs git checkout', 'git diff --name-only | xargs env git checkout',
] as const

// why: the git forms beside them that only read, or write as agents routinely do.
const gitAllowed = [
  'git --config-env=user.name=E status', 'git fetch', 'git fetch origin', 'git fetch origin main', 'git fetch origin \'+refs/heads/*:refs/remotes/origin/*\'',
  'git fetch origin refs/tags/v1:refs/tags/v1', 'git switch x', 'git mv a b', 'git rm f', 'git rm -r d', 'git rm --cached f', 'git rm -f f', 'git rm -rf d',
  'git checkout main', 'git checkout a', 'git checkout -b x', 'git checkout -b x origin/y', 'git checkout --orphan x', 'cd /tmp/clone && git checkout feat',
  'git diff --name-only | xargs git add', 'git diff --name-only | xargs git reset --', 'git st', 'cd /tmp/clone && bash -c \'cd /\' && git checkout feat',
] as const

// why: a cd that runs in a subshell, a substitution or a group run in a pipe leaves the outer line in the records.
const recordsCdScopes = [
  `cd ${records}/locks && (cd /tmp) && rm verify.lock`, `cd ${records}/locks && echo $(cd /tmp) && rm verify.lock`,
  `cd ${records}/locks && { cd /tmp; } | cat && rm verify.lock`,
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

for (const role of ['plain', 'unit'] as const) {
  // contract: gh is judged by an allowlist of forms: every form outside it, aliases, extensions and REST writes included, is refused in every session
  test(`a ${role} session refuses every gh form outside the allowlist`, async ($, on) => {
    await arrange($, on, role)
    // why: in a plain session no other guard judges these forms, so the closed list's own refusal is asserted; a unit's PR rule may refuse first.
    const deny = role === 'plain' ? expect.stringContaining(closedListRefusal) : expect.any(String)
    for (const command of ghDenied) expect({ command, deny: await bash($, command) }).toEqual({ command, deny })
  })

  for (const third of [0, 1, 2] as const) {
    // contract: every allowed gh form runs, the rerun exception and gh api's reads included
    test(`a ${role} session runs every allowed gh form of share ${third}`, async ($, on) => {
      await arrange($, on, role)
      for (const command of ghAllowed.filter((_command, index) => index % 3 === third)) {
        expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
      }
    })
  }

  // contract: gh pr's writes and checkout run outside a delegated unit only
  test(`a ${role} session ${role === 'unit' ? 'refuses' : 'runs'} gh pr's writes`, async ($, on) => {
    await arrange($, on, role)
    for (const command of prWrites) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: role === 'unit' ? expect.any(String) : undefined })
  })

  // contract: git config from the environment, alias case, fetch refspecs, the forms that discard work, push plumbing, checkout's path form and xargs' appended input are refused by the closed list
  test(`a ${role} session's closed list refuses the git write entries and their evasion routes`, async ($, on) => {
    await arrange($, on, role)
    for (const command of gitDenied) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.stringContaining(closedListRefusal) })
  })

  // contract: the git forms beside the new entries that only read, or that agents use routinely, run
  test(`a ${role} session runs the git forms beside the new entries`, async ($, on) => {
    await arrange($, on, role)
    for (const command of gitAllowed) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: undefined })
  })

  // contract: herdr's leading options are skipped before pane run, so its command is judged, and leading options without pane run or workspace create after them are refused
  test(`a ${role} session judges herdr pane run behind herdr's options`, async ($, on) => {
    await arrange($, on, role)
    for (const command of ['herdr --session s pane run P \'git push\'', 'herdr --json pane run P \'git push\'', 'herdr -s s pane run P \'git push\'', 'herdr --x y z w']) {
      expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.any(String) })
    }
  })

  // contract: checkout's operand counts as a commit only when git resolves it; a read that fails refuses it
  test(`a ${role} session refuses git checkout when git cannot resolve its operand`, async ($, on) => {
    const options: Options = {}
    await arrange($, on, role, options)
    options.failRun = argv => argv.includes('rev-parse') && argv.includes('--verify') ? { exitCode: 128, stderr: 'fatal' } : undefined
    expect(await bash($, 'git checkout feat')).toContain(closedListRefusal)
  })
}

// contract: a remote-only branch's checkout is refused naming git switch
test('git checkout of a branch only on the remote is refused naming git switch', async ($, on) => {
  await arrange($, on, 'plain')
  expect(await bash($, 'git checkout y')).toContain('`git switch y`')
})

// contract: with an alias set as a dotted key, the aliases are unreadable, so a word that is no builtin is refused
test('a dotted alias key makes the aliases unreadable', async ($, on) => {
  createWorld(on, { branch: 'feat', graph: { ...graph(), aliases: { 'ci.command': 'commit' } } }, { session: noFlow })
  expect(await bash($, 'git ci')).toContain('(its aliases are unreadable)')
  expect(await bash($, 'git status')).toBeUndefined()
})

// contract: a cd in a subshell, a substitution or a group run in a pipe never moves the outer line out of the records, so its write there is refused as one; inner shell code's cd is the closed list's row `cd /tmp/clone && bash -c 'cd /' && git checkout feat`
test('a cd in a nested context keeps the outer line in the records', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  for (const command of recordsCdScopes) expect({ command, deny: await bash($, command) }).toEqual({ command, deny: expect.stringContaining(recordsWrite) })
  expect(await bash($, `(cd ${records}/locks) && rm /tmp/verify.lock`)).toBeUndefined()
})

/**
 * Arranges a unit whose tool calls fail the reads that name a text, a given number of times per call.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @returns The world, and the call that fails its reads.
 */
async function arrangeFaults($: Engine, on: Parameters<typeof createWorld>[0]) {
  const options: Options = {}
  const world = await arrange($, on, 'unit', options)
  const failures = { read: '', left: 0 }
  /**
   * Fails the next reads that name the given text.
   * @param text - A process argument or a file path the read names.
   * @returns Whether this read fails.
   */
  const fails = (text: string): boolean => {
    if (failures.left === 0 || !text.includes(failures.read)) return false
    failures.left -= 1
    return true
  }
  options.failRun = argv => {
    if (fails(argv.join(' '))) throw new Error(`${failures.read} failed`)
    return undefined
  }
  options.failRead = path => fails(path)
  const call = (name: string, input: Record<string, unknown>, read: string, left: number): Promise<{ deny?: string }> => {
    Object.assign(failures, { read, left })
    return $.tool.call({ tool: `mcp__working-agreement__${name}`, ...input } as never)
  }
  return { world, call }
}

// contract: with the git common directory failing, commit and issue_comment are refused: a unit's cancel gate, which reads that directory first, denies either as an unknown cancel state
test('a failed common-directory read refuses commit and issue_comment', async ($, on) => {
  const { call } = await arrangeFaults($, on)
  for (const [name, input] of [['commit', { message: 'm' }], ['issue_comment', { number: 3, body: 'b' }]] as const) {
    expect({ name, deny: (await call(name, input, '--git-common-dir', 1)).deny }).toEqual({ name, deny: expect.stringContaining('whether this unit owes a cancel is unknown') })
  }
})

// why: the spawn record and the git common directory are the send tool's own reads, which it needs to address the coordinator, so either fault leaves the message undelivered without refusing the call; the coordinator pre-check reads the role from engine state, so no best-effort read takes the common-directory fault before them.
for (const [read, isDelivered] of [['--git-common-dir', false], ['hash-object', true], [`${records}/u/`, true], [`${records}/spawn/3.json`, false]] as const) {
  // contract: send is never refused by a fault in a read before or beneath its check, and delivers its message past the check's best-effort reads; its pass on doubt is the classification's, which no overrun reaches in the test world
  test(`send is never refused when its read of ${read} fails`, async ($, on) => {
    const { world, call } = await arrangeFaults($, on)
    expect(await call('send', { kind: 'inform', body: 'b' }, read, 1)).not.toHaveProperty('deny')
    const delivered = [...world.files.keys()].some(path => path.startsWith(`${records}/mail/coordinator-coord/new/`))
    expect({ read, delivered }).toEqual({ read, delivered: isDelivered })
  })
}

// contract: the coordinator's Bash is judged by the gh allowlist too
test('a coordinator session refuses a gh form outside the allowlist', async ($, on) => {
  createWorld(on, { branch: 'feat', graph: graph() }, { session: coordinator })
  expect(await bash($, 'gh workflow run ci.yml')).toEqual(expect.any(String))
})

// contract: an alias read a signal ended leaves the aliases unreadable, never no aliases; git config's own exit 1 is no aliases
test('an alias read a signal ended makes the aliases unreadable, and its exit 1 reads as none', async ($, on) => {
  const answer: { value: ReturnType<NonNullable<Options['failRun']>> } = { value: { signal: 'SIGKILL' } }
  createWorld(on, { branch: 'feat', graph: graph() }, { session: noFlow, failRun: argv => argv.includes('--get-regexp') ? answer.value : undefined })
  expect(await bash($, 'git ci')).toContain('(its aliases are unreadable)')
  answer.value = { exitCode: 1 }
  expect(await bash($, 'git ci')).not.toContain('(its aliases are unreadable)')
})

// contract: an operand read a signal ended is a failed read, which refuses checkout, never an operand that names no commit
test('git checkout whose operand read a signal ended is refused', async ($, on) => {
  const options: Options = {}
  await arrange($, on, 'plain', options)
  options.failRun = argv => argv.includes('rev-parse') && argv.includes('--verify') ? { signal: 'SIGKILL' } : undefined
  expect(await bash($, 'git checkout feat')).toContain(closedListRefusal)
})
