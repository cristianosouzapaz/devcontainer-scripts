import { diagnoseRuns, diagnosisComment } from './builders'
import type { Options } from './world'

/**
 * Builds the options of a fix unit at Code whose red of `./check` the diagnosis comment's approval pinned, as `/flow approve` leaves it:
 * the red run, the approval, the pinned red derived from that run exactly as approve does, and the comment cached and readable.
 * @returns The options, fresh for each call.
 */
export function buildApprovedRedOptions(): Options {
  const red = diagnoseRuns[0]!
  const { argv, tree, at, runId } = red
  return {
    session: { flow: 'fix', issues: [1], info: { 1: { title: 'bug', labels: ['ready-for-agent'], comments: [diagnosisComment] } } },
    unit: { runs: [red], approval: diagnosisComment.url, approvedRed: { argv, tree, at, runId } },
    comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1,
  }
}
