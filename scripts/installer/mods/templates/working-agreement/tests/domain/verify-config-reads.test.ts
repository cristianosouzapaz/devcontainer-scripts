import { expect } from 'claude-code/testing'

import { configPath, readConfigBlob } from '../../hooks/core/verify-config'
import { readRepositoryConfig } from '../../hooks/core/config-reader'
import { readFlowStatus, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { noFlow, verifyFile } from '../support/builders'
import { configBlob, createTestPort, createWorld, root } from '../support/world'
import type { Options, World } from '../support/world'

/** A git failure that is no proof of absence. */
const lockError = { exitCode: 128, stderr: 'fatal: lock held' }

/** The working tree's config file. */
const workingFile = `${root}/${configPath}`

test('a unit whose slice cannot be read shows its Verify config unreadable, never not found', async ($, on) => {
  createWorld(on, { branch: 'feat', ahead: 1 }, { verifyFile, failRun: argv => argv.join(' ').endsWith('rev-list --count c0..c1') ? lockError : undefined })
  const text = await readFlowStatus($) ?? ''
  expect(text).toMatch(/^Config {6}\.claude\/working-agreement\.json · unreadable — /m)
  expect(text).not.toContain('not found in the unit tree')
})

test('a config the unit tree lists yet cat-file cannot read is unreadable, naming the check', async ($, on) => {
  createWorld(on, { branch: 'feat', ahead: 1 }, { verifyFile, failRun: argv => argv.join(' ').includes(`cat-file blob `) && argv.join(' ').endsWith(`:${configPath}`) ? lockError : undefined })
  const text = await readFlowStatus($) ?? ''
  expect(text).toMatch(new RegExp(`^Config {6}\\.claude/working-agreement\\.json · unreadable — Verify config unreadable — \`fatal: lock held\`; check \`git cat-file -p \\S+:${configPath.replace('.', '\\.')}\``, 'm'))
})

test('a config blob git reports missing reads as missing', async (_$, on) => {
  const port = createTestPort(createWorld(on, { branch: 'feat' }, {}))
  expect(await readConfigBlob(port, configBlob('{"rules":[]}'))).toMatchObject({ kind: 'missing' })
})

for (const [name, options] of [
  ['cat-file exits 128', { failRun: (argv: string[]) => argv.join(' ').includes('cat-file blob') ? lockError : undefined }],
  ['the presence check exits 128', { failRun: (argv: string[]) => argv.join(' ').includes('cat-file') ? lockError : undefined }],
] as [string, Options][]) {
  test(`a config blob the repository holds reads as unreadable when ${name}, never missing`, async (_$, on) => {
    const port = createTestPort(createWorld(on, { branch: 'feat' }, { verifyFile, ...options }))
    expect(await readConfigBlob(port, configBlob(verifyFile))).toMatchObject({ kind: 'unreadable' })
  })
}

for (const [name, options] of [
  ['exists rejects', { existsFault: (path: string) => path === workingFile ? 'reject' as const : undefined }],
  ['the read fails', { failRead: (path: string) => path === workingFile }],
] as [string, Options][]) {
  test(`the working tree's config reads as unreadable when ${name}, never missing or invalid`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat' }, options)
    world.files.set(workingFile, verifyFile)
    expect(await readRepositoryConfig(createTestPort(world), { kind: 'found', value: root })).toMatchObject({ kind: 'unreadable' })
  })
}

test('a working tree with no config file reads as missing', async (_$, on) => {
  expect(await readRepositoryConfig(createTestPort(createWorld(on, { branch: 'feat' }, {})), { kind: 'found', value: root })).toMatchObject({ kind: 'missing' })
})

test('the Verify preview of a unit whose slice cannot be read says the config is unreadable, never missing', async ($, on) => {
  createWorld(on, { branch: 'feat', ahead: 1 }, { verifyFile, failRun: argv => argv.join(' ').endsWith('rev-list --count c0..c1') ? lockError : undefined })
  const text = (await runFlowCommand($, 'approve verify')).text ?? ''
  expect(text).toContain('Verify config unreadable — `the commit count of c0..c1 is unreadable: fatal: lock held; check git rev-list --count c0..c1`; check `git rev-list --count c0..c1`')
  expect(text).not.toContain('no verify command configured')
})

/**
 * Reads the Config note of the pane's latest view.
 * @param world - The test world.
 * @returns The note's text, or undefined without one.
 */
const readConfigNote = (world: World): string | undefined => world.views.at(-1)?.notes.find(note => note.key === 'Config')?.value

for (const [name, checkout] of [['without a unit', { branch: 'main' }], ['with a unit', { branch: 'feat', ahead: 1 }]] as const) {
  for (const [fault, options] of [
    ['exists check rejects', { existsFault: (path: string) => path === workingFile ? 'reject' as const : undefined }],
    ['read fails', { failRead: (path: string) => path === workingFile }],
  ] as [string, Options][]) {
    test(`${name}, a working-tree config whose ${fault} shows unreadable on /flow status and the pane, never nothing`, async ($, on) => {
      const world = createWorld(on, checkout, { verifyFile, ...name === 'without a unit' ? { session: noFlow } : {}, ...options })
      world.files.set(workingFile, verifyFile)
      await $.session.start({ cwd: root, surface: null, isInteractive: false })
      expect(readConfigNote(world)).toBe('config unreadable — see /flow status')
      expect(await readFlowStatus($)).toMatch(/^Config {6}\.claude\/working-agreement\.json in the working tree · unreadable — Verify config unreadable — /m)
    })
  }
}
