import type { GateRunEnqueued, GateRunRead, GateTreeVerdict, WorkingAgreementField, WorkingAgreementFlow, WorkingAgreementFlowArgs, WorkingAgreementFlowCall, WorkingAgreementIssueWrite, WorkingAgreementRelease, WorkingAgreementRemoteCommands, WorkingAgreementStep } from '../../types'
import { defaultFields } from './noun-flow'

/** What each op of the noun answers when its hook failed, given why. */
interface UnknownAnswers {
  flow: (args: WorkingAgreementFlowArgs, why: string) => WorkingAgreementFlow
  verifyRun: (why: string) => GateRunRead
  verifyTree: (why: string) => GateTreeVerdict
  enqueueRun: (why: string) => GateRunEnqueued
  step: (why: string) => WorkingAgreementStep
  writeIssue: (why: string) => WorkingAgreementIssueWrite
  release: (why: string) => WorkingAgreementRelease
  allowRemoteCommands: () => WorkingAgreementRemoteCommands
}

/** The fields the branch form answers inside its own answer, so none is a field of op 1's answer. */
const branchFields: readonly WorkingAgreementField[] = ['unsettled', 'ahead', 'landing', 'released']

/**
 * The answers of ops whose hook threw or ran past its budget: unknown, never a write's refusal, since a hook past its budget goes on after
 * its `.catch` answered. Nothing runs a write again on one of these.
 */
export const unknownAnswers: UnknownAnswers = {
  flow: (args, why) => args.form === 'list' ? { failed: why, list: args.calls.map(call => failForm(call, why)) } : failForm(args, why),
  verifyRun: why => ({ kind: 'unreadable', why }),
  verifyTree: why => ({ kind: 'refused', why: `the core gave no verdict for this tree (${why}), so nothing merges` }),
  enqueueRun: why => ({ kind: 'unknown', why }),
  step: why => ({ kind: 'unfinished', why: `the step may have run, or may still be running (${why})` }),
  writeIssue: why => ({ kind: 'unknown', text: `the write may have landed, or may still be running (${why}); read the issue before you write it again` }),
  release: error => ({ kind: 'failed', error }),
  allowRemoteCommands: () => ({ kind: 'unknown' }),
}

/**
 * Builds a form's failed answer: every field it would have answered, unreadable, marked as failed so a caller tells it from a record that
 * cannot be read.
 * @param call - The form and its fields.
 * @param why - Why the hook failed.
 * @returns The answer.
 */
function failForm(call: WorkingAgreementFlowCall, why: string): WorkingAgreementFlow {
  const { form } = call
  const own = form === 'issue' || form === 'branch' || form === 'mirror' || form === 'named' || form === 'start' ? [form] : []
  const fields = form === 'mirror' || form === 'named' || form === 'start' ? [] : (call.fields ?? defaultFields).filter(field => !branchFields.includes(field))
  return { failed: why, ...Object.fromEntries([...own, ...fields].map(field => [field, { kind: 'unreadable', why }])) }
}
