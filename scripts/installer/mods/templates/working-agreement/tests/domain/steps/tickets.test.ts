import { expect } from 'claude-code/testing'

import { subIssuesOfOne } from '../../support/hierarchy'
import { test } from '../../support/kit'
import { buildWriteCall } from '../../support/builders'
import { callModel, readCurrentStep, readFlowStatus, runFlowCommand, startPonytail, startSkill } from '../../support/helpers'
import { createWorld } from '../../support/world'
import type { Options } from '../../support/world'

const buildSpecDoneOptions = (): Options => ({
  session: { info: { 1: { title: 'feat', labels: ['ready-for-agent'] } } },
  unit: { skills: ['grilling', 'to-spec'] }, issueLabels: { 1: ['ready-for-agent'] },
})

test('a Small feature that never runs to-tickets shows Tickets skipped and reaches Code', async ($, on) => {
  createWorld(on, { branch: 'feat' }, buildSpecDoneOptions())
  expect(await readFlowStatus($)).toContain('↷ Tickets\n')
  expect(await readCurrentStep($)).toBe('Code')
})

test('optional Tickets becomes current when to-tickets starts', async ($, on) => {
  createWorld(on, { branch: 'feat' }, buildSpecDoneOptions())
  await startSkill($, 'to-tickets')
  expect(await readCurrentStep($)).toBe('Tickets')
})

test('Tickets is done only with a ready-for-agent sub-issue, and falls back when it is gone', async ($, on) => {
  const options = buildSpecDoneOptions()
  const { clock } = createWorld(on, { branch: 'feat' }, options)
  await startSkill($, 'to-tickets')
  options.subIssues = { 1: [{ state: 'open', labels: ['wayfinder:map'] }, { state: 'closed', labels: ['ready-for-agent'] }] }
  await clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ Tickets')
  expect(await readCurrentStep($)).toBe('Code')
  options.subIssues = { 1: [{ state: 'closed', labels: ['wayfinder:map'] }] }
  await clock.advance(61000)
  expect(await readCurrentStep($)).toBe('Tickets')
})

test('an optional Tickets read that errors before any good read is skipped with the error as its reason', async ($, on) => {
  const options = buildSpecDoneOptions()
  const { clock } = createWorld(on, { branch: 'feat' }, options)
  options.failing = subIssuesOfOne
  await clock.advance(61000)
  const status = await readFlowStatus($)
  expect(status).toContain('✓ Grill')
  expect(status).toContain('✓ Spec')
  expect(status).toContain('↷ Tickets · gh could not run:')
  expect(await readCurrentStep($)).toBe('Code')
})

test('a Tickets read that errors after a good read keeps the last good sub-issues', async ($, on) => {
  const options = buildSpecDoneOptions()
  const { clock } = createWorld(on, { branch: 'feat' }, options)
  await startSkill($, 'to-tickets')
  options.subIssues = { 1: [{ state: 'open', labels: ['ready-for-agent'] }] }
  await clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ Tickets')
  options.failing = subIssuesOfOne
  await clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ Tickets')
  expect(await readCurrentStep($)).toBe('Code')
})

test('a started Tickets with no sub-issues stays current once Code has a change, until the user skips it', async ($, on) => {
  createWorld(on, { branch: 'feat', changed: ['src/a.ts'] }, { ...buildSpecDoneOptions(), unit: { skills: ['grilling', 'to-spec', 'to-tickets'], } })
  expect(await readCurrentStep($)).toBe('Tickets')
  await runFlowCommand($, 'skip tickets no tickets needed')
  expect(await readFlowStatus($)).toContain('↷ Tickets')
  expect(await readCurrentStep($)).not.toBe('Tickets')
})

test('a repository write while a started optional Tickets is current is allowed', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, buildSpecDoneOptions())
  await startPonytail($, world)
  await startSkill($, 'to-tickets')
  expect(await readCurrentStep($)).toBe('Tickets')
  const [verdict] = await callModel($, world, [buildWriteCall('src/a.ts')])
  expect(verdict?.deny).toBeUndefined()
  expect(JSON.stringify(verdict)).not.toContain('Tickets')
})
