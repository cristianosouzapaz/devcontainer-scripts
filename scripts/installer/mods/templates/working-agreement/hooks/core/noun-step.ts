import type { WorkingAgreementStep, WorkingAgreementStepArgs } from '../../types'
import { describeDiagnoseNeed } from '../domain/instruction'
import { describeUnpinned } from '../domain/records'
import type { Session } from '../domain/records'
import { isStopped } from '../domain/outcome'
import { handoffCarryingRefusal, handoffRunningRefusal, judgeAutoHandoff, runHandoffCommand } from '../features/handoff'
import { settle } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { createFeaturePort, readReported } from './feature-port'
import { logStep } from './best-effort'
import { noteMerger } from './merger'
import { readFlow } from './noun-flow'
import { repaint } from './pane-view'
import { atomicReplace } from './record-store'
import { readCommonDir, reportedPath } from './record-paths'
import { withRecordLock } from './session-memory'
import { readSession, updateSession } from './session-records'
import { authorizeSteps, runApproveStep, runFollowUpStep, runSkipStep } from './user-steps'

/**
 * Answers op 4: applies a user step through the functions `/flow` runs, judged by the core's own checks, or settles an owed handoff
 * notice or correction by a compare-and-set under the record lock, notes in memory who merges this session's unit, or opens its Flow pane.
 * @param port - The engine calls of the noun's hook.
 * @param args - The form and its step.
 * @returns What the step did.
 */
export async function applyUserStep(port: EnginePort, args: WorkingAgreementStepArgs): Promise<WorkingAgreementStep> {
  if (args.form === 'automatic') {
    const judged = await judgeAutoHandoff(createFeaturePort(port), args.turnId, args.reason)
    return judged.kind === 'started' ? { kind: 'started' } : { kind: 'held', gate: judged.gate, isWatched: judged.isWatched }
  }
  if (args.form === 'settle') return { kind: await settleOwed(port, args) ? 'settled' : 'stale' }
  if (args.form === 'authorize') return await authorizeSteps(port, args.skills) ? { kind: 'applied', text: `authorized ${args.skills.join(', ')}` } : { kind: 'refused', why: 'this session declares no unit to record the authorisation on' }
  if (args.form === 'merger') {
    const noted = await noteMerger(port, args.by)
    if (noted === 'refused') return { kind: 'refused', why: 'this session declares no unit to merge' }
    // why: started now and never awaited, so its teller waits on no paint and on no sidebar report.
    if (noted === 'changed') void logStep(port, 'merge row repaint', () => repaint(port, [port.cause]))
    return { kind: 'applied', text: args.by === null ? 'the user merges this unit' : `merge by ${args.by}` }
  }
  if (args.form === 'open') {
    await port.openPane()
    return { kind: 'applied', text: 'Flow pane opened.' }
  }
  if (args.step === 'handoff') {
    const text = await runHandoffCommand(createFeaturePort(port), args.args)
    return text === handoffRunningRefusal || text === handoffCarryingRefusal ? { kind: 'refused', why: text } : { kind: 'applied', text }
  }
  if (args.step === 'approve') {
    // why: the approval's own checks pin the red but never ask whether Diagnose waits, so the core judges that first, as approve_unit does.
    const read = (await readFlow(port, { form: 'session', fields: ['unit.diagnose'], approve: { diagnosis: args.diagnosis, cited: args.cited } }))['unit.diagnose']
    if (read?.kind === 'unreadable') return { kind: 'refused', why: `this unit's Diagnose cannot be judged: ${read.why}` }
    const wait = read?.kind === 'found' ? read.value : null
    if (!wait) return { kind: 'refused', why: 'this unit has no Diagnose to approve' }
    if (wait.need === 'done') return { kind: 'refused', why: 'this unit\'s Diagnose is already approved' }
    if (!wait.isWaitingApproval) return { kind: 'refused', why: wait.unread ?? `this unit's Diagnose is not waiting for approval: ${describeDiagnoseNeed(wait.need, (await readSession(port)).unit?.issues ?? [], wait.miss)}` }
    if (!wait.diagnosisUrl || !wait.red) return { kind: 'refused', why: `${args.diagnosis} is not a comment of this unit's issues` }
    if (wait.red.kind !== 'pinned') {
      const cite = (example: string): string => `cite the one the diagnosis was written on by its argv JSON: /flow approve ${args.diagnosis} ${example}`
      return { kind: 'refused', why: describeUnpinned(wait.red, args.diagnosis, cite, args.cited), red: wait.red }
    }
    return answerRun(await settle(runApproveStep(port, `${args.diagnosis} ${JSON.stringify(args.cited)}`, '', false)))
  }
  return answerRun(await settle(args.step === 'skip' ? runSkipStep(port, args.args, '', false) : runFollowUpStep(port, args.args, '', false)))
}

/**
 * Words a step runner's result as op 4's answer: a plain refusal changed nothing, while a stop, an unfinished step or a throw may have.
 * @param settled - The runner's result, or its throw.
 * @returns The answer.
 */
function answerRun(settled: Result<Result<string>>): WorkingAgreementStep {
  if (!settled.isOk) return { kind: 'unfinished', why: settled.error.split('\n')[0] ?? settled.error }
  const result = settled.value
  if (result.isOk) return { kind: 'applied', text: result.value }
  return isStopped(result) || 'isUnknown' in result ? { kind: 'unfinished', why: result.error } : { kind: 'refused', why: result.error }
}

/**
 * Settles an owed handoff notice or correction once its sender delivered it: a notice whose key the session still owes, not pending, is
 * cleared and its key listed as reported on the unit branch; a correction is cleared while the failure it corrects is still the session's,
 * and dropped, answered stale, once that failure was replaced.
 * @param port - The engine calls.
 * @param owed - The notice's or the correction's key.
 * @returns Whether it settled; a stale settle writes nothing but that drop.
 */
function settleOwed(port: EnginePort, owed: { notice: string } | { correction: string }): Promise<boolean> {
  const isFailed = (saved: Session): boolean => 'correction' in owed && saved.handoff?.state === 'failed' && saved.handoff.apiError?.key === owed.correction
  return withRecordLock(async () => {
    const change = (saved: Session): Session | null => {
      if ('notice' in owed) return saved.handoffNotice?.key === owed.notice && saved.handoffNotice.kind !== 'pending' ? { ...saved, handoffNotice: undefined } : null
      // why: once a retry or a newer outcome replaced the failure, its correction would mislead, so the field is dropped in the same write that sees it.
      if (!isFailed(saved)) return saved.handoffCorrection?.key === owed.correction ? { ...saved, handoffCorrection: undefined } : null
      if (saved.handoffCorrection && saved.handoffCorrection.key !== owed.correction) return null
      return { ...saved, handoffCorrection: undefined }
    }
    const before = await readSession(port)
    const next = change(before)
    if (!next) return false
    // why: the reported key lands before the notice is cleared, so a reload between the two still counts the notice as reported.
    if ('notice' in owed && before.unit) await listReported(port, before.unit.branch, owed.notice)
    const written = await updateSession(port, change)
    return written !== null && ('notice' in owed || isFailed(written.session))
  })
}

/**
 * Adds a settled notice's key to the unit branch's list of reported handoffs.
 * @param port - The engine calls.
 * @param branch - The unit branch.
 * @param key - The notice's key.
 * @throws When the list cannot be read or written, naming it.
 */
async function listReported(port: EnginePort, branch: string, key: string): Promise<void> {
  const common = await readCommonDir(port)
  if (common.kind !== 'found') throw new Error(`the reported handoffs of ${branch} cannot be written: this session's repository cannot be read`)
  const path = reportedPath(common.value, branch)
  const keys = await readReported(port, path)
  if (!keys.isOk) throw new Error(keys.error)
  if (!keys.value.includes(key)) await atomicReplace(port, path, JSON.stringify([...keys.value, key]))
}
