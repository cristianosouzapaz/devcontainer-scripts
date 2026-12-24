import { expect } from 'claude-code/testing'

import { test } from '../../support/kit'
import { buildWriteCall, noFlow } from '../../support/builders'
import { callModel, readFlowStatus, readPromptContext, startPonytail } from '../../support/helpers'
import { common, createWorld, records, root } from '../../support/world'

for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
  test(`${tool} on the default branch is denied before the tool runs`, async ($, on) => {
    const ran: string[] = []
    createWorld(on, { branch: 'main' }, { afterTool: () => { ran.push(tool) } })
    const path = `${root}/src/a.ts`
    const input = tool === 'NotebookEdit' ? { notebook_path: path, new_source: '' }
      : tool === 'Edit' ? { file_path: path, old_string: 'old', new_string: 'new' } : { file_path: path, content: '' }
    const result = await $.tool.call({ tool, ...input } as never)
    expect(result.deny).toContain('writing on the default branch (main)')
    // why: the advice cuts from the landing branch (here main, with no holder), never `git switch -c` from HEAD.
    expect(result.deny).toMatch(/worktree add -b \S+ \S+ main/)
    expect(result.deny).not.toContain('git switch -c')
    expect(ran).toHaveLength(0)
  })
}

test('feature-branch writes pass even after switching away from the unit branch', async ($, on) => {
  const git = { branch: 'feat-a' }
  const world = createWorld(on, git)
  await startPonytail($, world)
  expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny).toBeUndefined()
  git.branch = 'feat-b'
  expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny).toBeUndefined()
})

for (const branch of ['main', 'feature']) {
  test(`a subagent write is judged on its ${branch} checkout, not the session checkout`, async ($, on) => {
    const world = createWorld(on, { branch: branch === 'main' ? 'feature' : 'main', worktrees: { '/linked': { branch } } })
    await startPonytail($, world, 'worker')
    const [result] = await callModel($, world, [buildWriteCall('/linked/new/deep/file.ts')], 'worker')
    if (branch === 'main') expect(result?.deny).toContain('default branch (main)')
    else expect(result?.deny).toBeUndefined()
  })
}

// contract: in an inert session, outside every repository with no unit, the file-write guard still refuses a relative path
test('relative paths are denied even outside a repository', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { session: noFlow, isOutsideRepo: true, isStateAbsent: true })
  expect((await $.tool.call({ tool: 'Write', file_path: 'src/a.ts', content: '' })).deny).toContain('pass an absolute path')
})

test('an outside symlink into the default checkout is denied, including missing descendants', async ($, on) => {
  createWorld(on, { branch: 'main' }, { symlinks: { '/tmp/link': root } })
  expect((await $.tool.call(buildWriteCall('/tmp/link/new/deep/file.ts'))).deny).toContain('default branch (main)')
})

test('an existing file symlink into the default checkout is denied', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { symlinks: { '/tmp/link': `${root}/a.ts` } })
  world.files.set(`${root}/a.ts`, 'old')
  expect((await $.tool.call(buildWriteCall('/tmp/link'))).deny).toContain('default branch (main)')
})

test('an existing path without an engine realpath fails closed', async ($, on) => {
  createWorld(on, { branch: 'feature' }, { symlinks: { '/tmp/dangling': null } })
  expect((await $.tool.call(buildWriteCall('/tmp/dangling'))).deny).toContain('check failed')
})

test('ignored files pass on the default branch', async ($, on) => {
  createWorld(on, { branch: 'main' }, { ignored: [`${root}/cache/a.ts`] })
  expect((await $.tool.call(buildWriteCall('cache/a.ts'))).deny).toBeUndefined()
})

for (const [name, path, repositoryCommon] of [
  ['submodule', `${root}/submodule`, `${common}/modules/submodule`],
  ['nested repository', `${root}/nested`, `${root}/nested/.git`],
  ['other repository', '/other', '/other/.git'],
] as const) {
  test(`a ${name} with a different common dir passes`, async ($, on) => {
    createWorld(on, { branch: 'main' }, { repositories: { [path]: { common: repositoryCommon, branch: 'main' } } })
    expect((await $.tool.call(buildWriteCall(`${path}/new/file.ts`))).deny).toBeUndefined()
  })
}

for (const [name, path, repositoryCommon] of [
  ['submodule', `${root}/submodule`, `${common}/modules/submodule`],
  ['nested repository', `${root}/nested`, `${root}/nested/.git`],
  ['other repository', '/other', '/other/.git'],
  ['second clone of the session repository', '/clone', '/clone/.git'],
] as const) {
  for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
    test(`${tool} into a ${name} that carries the working agreement, on its default branch, is denied`, async ($, on) => {
      const world = createWorld(on, { branch: 'feature' }, { repositories: { [path]: { common: repositoryCommon, branch: 'main' } } })
      world.files.set(`${path}/.claude/working-agreement.json`, '{}')
      const target = `${path}/src/a.ts`
      const input = tool === 'NotebookEdit' ? { notebook_path: target, new_source: '' }
        : tool === 'Edit' ? { file_path: target, old_string: 'old', new_string: 'new' } : { file_path: target, content: '' }
      const result = await $.tool.call({ tool, ...input } as never)
      expect(result.deny).toContain(`writing on the default branch (main) of ${path}`)
      expect(result.deny).toContain(`git -C ${path} switch -c <name>`)
    })
  }
}

for (const [name, branch, path, ignored] of [
  ['on a non-default branch', 'feature', '/other/src/a.ts', []],
  ['with a detached HEAD', 'HEAD', '/other/src/a.ts', []],
  ['at a git-ignored path', 'main', '/other/cache/a.ts', ['/other/cache/a.ts']],
] as [string, string, string, string[]][]) {
  test(`a write into another repository that carries the working agreement ${name} passes`, async ($, on) => {
    const world = createWorld(on, { branch: 'feature' }, { repositories: { '/other': { common: '/other/.git', branch } }, ignored })
    world.files.set('/other/.claude/working-agreement.json', '{}')
    expect((await $.tool.call(buildWriteCall(path))).deny).toBeUndefined()
  })
}

test('paths outside every repository pass', async ($, on) => {
  createWorld(on, { branch: 'main' })
  expect((await $.tool.call(buildWriteCall('/tmp/notes.md'))).deny).toBeUndefined()
})

// contract: in an inert session, outside every repository with no unit, an absolute write passes
test('an absolute write from a session outside a repository passes', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: noFlow, isOutsideRepo: true, isStateAbsent: true })
  expect((await $.tool.call(buildWriteCall('/tmp/notes.md'))).deny).toBeUndefined()
})

test('git metadata outside the records directory is not judged', async ($, on) => {
  createWorld(on, { branch: 'main' }, { repositories: { [common]: { common, branch: 'main' } } })
  expect((await $.tool.call(buildWriteCall(`${common}/config`))).deny).toBeUndefined()
})

for (const branch of ['main', 'feature', 'HEAD']) {
  test(`the records directory is denied with ${branch} checked out`, async ($, on) => {
    createWorld(on, { branch }, { symlinks: { '/tmp/records': common }, ignored: [`${records}/x`] })
    for (const path of [`${records}/x`, `${records}/v/x.json`, '/tmp/records/working-agreement/new/x']) {
      const result = await $.tool.call(buildWriteCall(path))
      expect(result.deny).toContain("cannot write the mod's records")
      expect(result.deny).toContain('from their own terminal')
    }
    expect((await $.tool.call(buildWriteCall(`${common}/working-agreement-backup/x`))).deny).toBeUndefined()
  })
}

test('detached HEAD at the default branch commit passes', async ($, on) => {
  const world = createWorld(on, { branch: 'HEAD', ahead: 0 })
  await startPonytail($, world)
  expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny).toBeUndefined()
})

for (const flow of [null, 'large-feature', 'small-feature', 'fix']) {
  test(`flow ${flow} and unavailable GitHub do not gate feature-branch writes`, async ($, on) => {
    const world = createWorld(on, { branch: 'feature' }, { session: { ...noFlow, flow }, failing: 'gh', unit: { skills: [] } })
    await startPonytail($, world)
    expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny).toBeUndefined()
  })
}

test('layer-2 denies count as blocked edits without changing the record format', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  await $.tool.call(buildWriteCall('src/a.ts'))
  await world.clock.settle()
  expect(await readFlowStatus($)).toContain('Blocked')
  expect(world.sessions.get('sid')?.blocked.edits).toBe(1)
})

test('a default-branch unit asks to re-declare on its branch', async ($, on) => {
  createWorld(on, { branch: 'main' })
  const context = await readPromptContext($)
  expect(context).toContain('current step: Code')
  expect(context).toContain("re-declare on the unit's branch")
})

for (const [read, command] of [
  ['its checkout read', 'rev-parse --path-format=absolute --git-common-dir --show-toplevel'],
  ['its ignore check', 'check-ignore --'],
  ['its HEAD read', 'symbolic-ref -q HEAD'],
] as const) {
  // contract: a write on the default branch whose guard read a signal ended is denied, never allowed as outside a checkout, ignored or detached
  test(`a write on the default branch whose ${read} a signal ended is denied`, async ($, on) => {
    const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.join(' ').includes(command) ? { signal: 'SIGKILL' } : undefined })
    const result = await $.tool.call(buildWriteCall('src/a.ts'))
    expect(result.deny).toContain('SIGKILL')
    expect(world.runs.some(run => run.includes(command))).toBe(true)
  })
}

// contract: a HEAD read that exits 1 on its own, a detached HEAD, still allows the write
test('a detached HEAD read as exit 1 still allows the write', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { failRun: argv => argv.join(' ').includes('symbolic-ref -q HEAD') ? { exitCode: 1 } : undefined })
  await startPonytail($, world)
  expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny).toBeUndefined()
  expect(world.runs.some(run => run.includes('symbolic-ref -q HEAD'))).toBe(true)
})
