import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { mailNudge, mailBox, unitAt } from '../support/mail'
import { approvalCommand, diagnosed, diagnoseRuns, diagnosisComment, trivialFlow, verifyFile, verifyId } from '../support/builders'
import { enterOwnPrompt, readFlowReport, readFlowStatus, readStatusRow } from '../support/helpers'
import { createTestPort, createWorld, markSpawned, records, seedDelegation } from '../support/world'
import type { Options } from '../support/world'

const url = diagnosisComment.url
const options = (): Options => ({
  session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
  unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
})

// contract: the Delegation row of /flow report credits no step to a delegated unit that records none, even one whose diagnosis is approved
test('the report of an approved delegated unit that records no step names none taken', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { ...options(), unit: diagnosed })
  seedDelegation(world, 'coord', [1])
  expect(readStatusRow(await readFlowReport($), 'Delegation')).toBe('Delegation  on')
})

// contract: the Delegation row of /flow report names the /flow approve a delegated unit's steps hold as taken, while /flow status shows no Delegation row
test('the report of a delegated unit whose steps hold /flow approve says it was taken, and its status does not', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { ...options(), unit: { ...diagnosed, steps: ['/flow approve'] } })
  seedDelegation(world, 'coord', [1])
  expect({ report: readStatusRow(await readFlowReport($), 'Delegation'), status: readStatusRow(await readFlowStatus($), 'Delegation') })
    .toEqual({ report: 'Delegation  on · took /flow approve', status: '' })
})

/**
 * Puts an answer from the user's mailbox in this unit's mailbox, as the user's inbox would send it.
 * @param files - The world's files.
 * @param body - The answer's text.
 */
function deliverUserAnswer(files: Map<string, string>, body: string): void {
  const envelope = { v: 2, id: 'q-1-re-user', kind: 'answer', from: 'user', to: unitAt(1), issue: 1, in_reply_to: 'q-1', seq: 1,
    created_at: new Date(5).toISOString(), expects: '', attempt: 1, body, refs: [], author: 'agent', options: [] }
  files.set(`${mailBox(1)}/new/q-1-re-user.1.json`, JSON.stringify(envelope))
}

// contract: a mailbox answer that names the diagnosis approval is delivered as information and leaves Diagnose waiting for the user's typed /flow approve
test('a mailbox answer from the user never approves a diagnosis', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, options())
  markSpawned(world, [1])
  deliverUserAnswer(world.files, `/flow approve ${url}`)
  expect(await enterOwnPrompt($, mailNudge)).toContain(`from user (seq 1`)
  expect(world.sessions.get('sid')?.units[0]?.approval).toBeUndefined()
  expect((await createTestPort(world).readFlow({ form: 'session', fields: ['unit.diagnose'] }))['unit.diagnose']).toMatchObject({ kind: 'found', value: { need: 'approval', isWaitingApproval: true } })
})

// contract: a mailbox answer that names the Verify config approval is delivered as information and approves no config
test('a mailbox answer from the user never approves a Verify config', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true, changed: ['src/a.ts'], tree: 'tree' }, { session: trivialFlow(), verifyFile })
  markSpawned(world, [1])
  deliverUserAnswer(world.files, `/flow approve verify ${verifyId()} and ${approvalCommand()}`)
  expect(await enterOwnPrompt($, mailNudge)).toContain(`from user`)
  expect([...world.files.keys()].some(path => path.startsWith(`${records}/ok/`))).toBe(false)
})
