import type { IssueComment } from '../../types'
import { findFlow, hasDiagnoseStep } from '../domain/flow-definitions'
import type { Identity, IssueInfo, Unit } from '../domain/records'
import { judgeDiagnose } from '../domain/step-states'
import type { DiagnoseJudgement } from '../domain/step-states'
import { readBodiedComments } from '../lib/github'
import type { EnginePort } from './engine-port'
import { readUnit } from './branch-units'

/** A unit's Diagnose as an approval sees it: its judgement on fresh comments, with the unit, those comments and the first comment read that failed. */
export interface DiagnoseWait { judgement: DiagnoseJudgement; unit: Unit; comments: IssueComment[]; unread?: string }

/**
 * Judges a unit's Diagnose on comments read fresh from GitHub, so an approval or a refusal never rests on a stale cache.
 * @param port - The engine calls.
 * @param identity - The unit.
 * @param flow - Its declared flow.
 * @returns The judgement, or null when the flow has no Diagnose step or the unit skipped it.
 */
export async function readDiagnoseWait(port: EnginePort, identity: Identity, flow: string | null): Promise<DiagnoseWait | null> {
  const definition = findFlow(flow)
  if (!definition || !hasDiagnoseStep(definition)) return null
  const unit = await readUnit(port, identity)
  if (unit.skips?.some(skip => skip.step === 'diagnose')) return null
  const info: Record<string, IssueInfo> = {}
  const comments: IssueComment[] = []
  const failures: string[] = []
  for (const issue of identity.issues) {
    const read = await readBodiedComments(port.processes, issue)
    info[issue] = read.isOk ? { title: '', labels: [], comments: read.value } : { error: read.error }
    if (read.isOk) comments.push(...read.value)
    else failures.push(`could not read #${issue}: ${read.error}`)
  }
  return { judgement: judgeDiagnose(unit, identity.issues, info, { kind: 'fresh' }), unit, comments, ...(failures.length ? { unread: failures[0] } : {}) }
}
