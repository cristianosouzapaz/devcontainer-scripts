import { findDialog, identifyDialog } from '../domain/dialogs'
import { describeStallRecordDefect, parseStallRecord } from '../domain/liveness'
import { markForAgent } from '../domain/messages'
import { stop } from '../domain/outcome'
import { readJsonFile } from '../lib/json'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { outsideHerdr } from './herdr-worktrees'
import { clearStallRecord } from './liveness'
import { stallPath } from './record-paths'
import { readCommonDir } from './record-paths'
import { readSpawnedSessionId } from './spawn-record'
import { matchRead } from '../lib/read'
import { describeReadFailure } from '../domain/read-direction'
import { describeHerdrFailure, readUnitHost } from './unit-host'

/**
 * Sends Esc to a stalled unit only when a stall report named the dialog, the catalogue allows Esc on it, and the pane, read again just
 * before acting, still shows it; then forgets the report, so the unit's next stall is reported again.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param dialog - The catalogue id the report named.
 * @param key - The key asked for, if any.
 * @returns What was sent, or the first unmet check.
 */
export async function dismissDialog(port: EnginePort, issue: number, dialog: unknown, key: unknown): Promise<Result<string>> {
  if (key !== undefined && key !== 'Escape') return fail('only Escape is ever sent: never Enter, a digit, "Yes" or "Don\'t show again"')
  if (typeof dialog !== 'string' || !dialog.trim()) return fail('dialog must be the catalogue id the stall report named')
  const entry = findDialog(dialog.trim())
  if (!entry) return fail(`${dialog} is not in the dialog catalogue: a dialog the mod does not know is the user's to answer in the unit's pane`)
  if (!entry.key) return fail(`the mod sends no key to ${entry.name}: it is the user's to answer in the unit's pane`)
  const host = await readUnitHost(port)
  const read = await readCommonDir(port)
  // read site: dialog-dismissal.dismissDialog.common
  if (!host || read.kind === 'absent') return fail(outsideHerdr)
  if (read.kind === 'unreadable') return fail(`${describeReadFailure(read.failure)}; nothing sent`)
  const common = read.value
  // read site: dialog-dismissal.dismissDialog
  const spawned = matchRead<string, Result<string | null>>(await readSpawnedSessionId(port, issue), { found: succeed, absent: () => succeed(null),
    unreadable: failure => fail(`${describeReadFailure(failure)}; nothing sent`) })
  if (!spawned.isOk) return spawned
  const session = spawned.value
  // why: a stall record that cannot be read names no dialog, so the dismissal is refused naming the read, never taken for no report.
  const stall = await readJsonFile(port.files, stallPath(common, issue))
  if (stall.kind === 'unreadable') return fail(`${describeReadFailure(stall.failure)}; no key sent`)
  // why: a record that is there but fails validation is unreadable too, never folded into a proven absence.
  const defect = stall.kind === 'found' ? describeStallRecordDefect(stall.value) : undefined
  if (defect) return fail(`${stallPath(common, issue)} is unreadable: ${defect}; no key sent`)
  const record = parseStallRecord(stall.kind === 'found' ? stall.value : undefined)
  if (!session || record?.session !== session || record.dialog !== entry.id) {
    return fail(`no stall report of #${issue}'s current session named ${entry.id}: only a dialog a report named is cleared`)
  }
  // read site: dialog-dismissal.dismissDialog.workspace
  const listed = await settle(host.list(port))
  if (!listed.isOk) return fail(`${describeReadFailure(describeHerdrFailure(issue, listed.error))}; no key sent`)
  const workspace = listed.value.find(each => each.issue === issue)
  if (!workspace) return fail(`#${issue} has no open workspace`)
  // read site: dialog-dismissal.dismissDialog.screen
  // why: the pane can change between the report and this call, and a key meant for one dialog may answer another.
  const screen = await settle(host.screen(port, workspace))
  if (!screen.isOk) return fail(`${describeReadFailure(describeHerdrFailure(issue, screen.error, workspace.workspaceId))}; no key sent`)
  const seen = identifyDialog(screen.value)
  if (seen.kind !== 'known' || seen.entry.id !== entry.id) return fail(`#${issue}'s pane no longer shows ${entry.name}, so nothing was sent: read it with unit_read`)
  await host.keys(port, workspace, entry.key)
  const cleared = await clearStallRecord(port, common, issue)
  // why: a stall record left in place hides the unit's next stall, so a removal whose outcome is unknown is named rather than reported as sent alone.
  if (cleared.kind === 'failed') {
    const path = stallPath(common, issue)
    return stop(`sent Esc to #${issue}, which showed ${entry.name}; ${cleared.step} its stall record ${path} failed (${cleared.error}), so whether it is still there is unknown; `
      + `remove ${path} if present, and read unit_read ${issue} to see it resume`)
  }
  return succeed(markForAgent(`Sent Esc to #${issue}, which showed ${entry.name}. Its next stall is reported again; read it with unit_read to see it resume.`))
}
