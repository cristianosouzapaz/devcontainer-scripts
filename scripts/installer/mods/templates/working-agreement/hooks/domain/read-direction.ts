import type { ReadFailure } from '../lib/read'

/**
 * Which way a read site leans when its read failed: grant refuses, naming the read and its check; revoke takes back what it can prove;
 * display shows the unknown fact; guard never refuses or reports on doubt and takes the benign answer; proceed-and-say acts and leads its answer with the unknown fact.
 */
export type ReadDirection = 'grant' | 'revoke' | 'display' | 'guard' | 'proceed-and-say'

/**
 * The core's converted read sites and their directions; each site carries a `// read site: <id>` marker naming its key here, an id being
 * `<file>.<function>` with `.<purpose>` when one function holds two sites. The delegation layer's sites are in delegation-read-sites.ts;
 * the Bats read-sites check imports both tables, so no hook does.
 * @public
 */
export const readSites = {
  'ponytail-gate.judgePonytail': 'grant',
  'flow-command.refuseMidTurn': 'grant',
  'declaration.declareFlow.provenance': 'grant',
  'kit-worktrees.sweepKitWorktrees.root': 'guard',
  'pane-view.refreshView': 'display',
  'tool-run.findRecordedRun': 'display',
  'position.readUnitFlow': 'display',
  'session-records.initializeSession': 'grant',
  'session-records.readSeededState': 'grant',
  'session-records.mirrorSession': 'grant',
  'session-host.readSessionLiveness': 'display',
  'pruning.pruneRecords': 'guard',
  'pruning.pruneFiles': 'guard',
  'unit-state.resolveDependencyBase': 'grant',
  'start-base.classifyBlockers': 'grant',
  'declaration.declareFlow.keepsBase': 'grant',
  'declaration.declareFlow.delivered': 'grant',
  'declaration.readBranchBase': 'grant',
  'unit-state.readIntegrationGap': 'grant',
  'unit-state.readCollector': 'grant',
  'branch-units.mergeUnits': 'grant',
  'child-end.isStoredEndKept': 'guard',
  'kit-worktrees.sweepKitWorktrees.ancestry': 'revoke',
  'child-end.judgeReachableFromParent': 'display',
  'child-end.readChildEnd': 'display',
  'child-end.findNewest': 'display',
  'integration.readChildIntegration': 'display',
  'declaration.declareFlow.rederived': 'grant',
  'declaration.readJoinedHead': 'grant',
  'declaration.declareFlow.holder': 'guard',
  'declaration.declareFlow.parent': 'grant',
  'declaration.declareFlow.slice': 'grant',
  'declaration.declareFlow.previous': 'grant',
  'integration.judgeChild': 'display',
  'position.locatePosition': 'display',
  'pruning.judgeConcluded': 'revoke',
  'unit-github.readDeclaredConclusion': 'grant',
  'verify.verifyUnit': 'grant',
  'unit-state.readIntegrationGap.moved': 'grant',
  'hierarchy.readSettleContext': 'grant',
  'hierarchy.readBlockerBases': 'grant',
  'hierarchy.walkToHolder': 'grant',
  'hierarchy-hold.listUnfinished': 'grant',
  'hierarchy-hold.readInFlight': 'grant',
  'hierarchy-hold.walkContainers': 'grant',
  'hierarchy.judgeNode': 'grant',
  'hierarchy.judgeIntegrated': 'grant',
  'unit-state.resolveDependencyBase.branch': 'grant',
  'verify-config.readVerifyConfig': 'grant',
  'verify-config.readConfigBlob': 'guard',
  'verify-config.readRepositoryConfig': 'display',
  'verify.readPreviewedConfig': 'display',
  'issue-write.readIssuesConfig': 'grant',
  'verify-queue.readVerifyLock': 'display',
  'verify-queue.readVerifyQueue.marker': 'display',
  'declaration.declareFlow.excluded': 'grant',
  'declaration.declareFlow.root': 'grant',
  'call-judgement.judgeToolCall': 'grant',
  'unit-state.readDefaultBase': 'grant',
  'verify.readPreviewedConfig.root': 'grant',
  'verify.verifyUnit.root': 'grant',
  'handoff.finishHandoff': 'grant',
  'handoff.judgeDocument': 'grant',
  'pruning.pruneRecords.root': 'guard',
  'status.renderFlowStatus.root': 'display',
  'session-records.initializeSession.common': 'grant',
  'record-paths.readIdentityHash': 'grant',
  'session-records.mirrorSession.common': 'grant',
  'record-declarations.readDeclarations': 'grant',
  'session.handleClassicSessionStart': 'guard',
  'session.handleFileChanged': 'guard',
  'pane-view.observe.common': 'display',
  'status.renderFlowStatus.common': 'display',
  'flow-command.runSubcommand.common': 'display',
  'session-host.refreshSessionHost': 'guard',
  'run.run': 'grant',
  'verify.verifyUnit.common': 'grant',
  'tool-run.prepareRunLog': 'grant',
  'repository.readWorkingTree': 'grant',
  'session-publish.publishFenced': 'grant',
  'verify.writeVerifyEvidence': 'grant',
  'run-view.finishRunView': 'grant',
  'call-judgement.judgeToolCall.common': 'grant',
  'verify.readVerifyEvidence': 'grant',
  'verify.readVerifyState': 'grant',
  'verify-config.isVerifyApproved': 'grant',
  'merge-gate.verifyMergeTarget': 'grant',
  'gate-reuse.readGateRecords': 'guard',
  'default-branch-watch.fingerprintDefaultBranch': 'display',
  'run-view.readRunLog': 'display',
  'verify-queue.readVerifyLock.common': 'display',
  'violation-store.readDismissals': 'display',
  'violation-store.dismissViolations': 'grant',
  'pruning.pruneFiles.common': 'guard',
  'gate-runs.readCommon': 'guard',
} as const satisfies Record<string, ReadDirection>

/**
 * Words a failed read for a reply or an error, the one form every converted site uses: what was read, why it is unreadable, and what to check;
 * a verbatim refusal is its own error.
 * @param failure - The failed read.
 * @returns The sentence fragment, without a final period; the caller adds the action's own words.
 */
export function describeReadFailure(failure: ReadFailure): string {
  if (failure.isVerbatim) return failure.error
  return `${failure.what} ${failure.isPlural ? 'are' : 'is'} unreadable: ${failure.error}; check ${failure.check}`
}
