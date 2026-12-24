import { isAbsent, removeFile } from '../lib/files'
import type { Identity } from '../../types'
import { isIssueNumber, isNonEmptyString, isRecord } from '../lib/guards'
import { parseJson, readJsonFile } from '../lib/json'
import { hasExitedZero } from '../lib/process'
import { matchRead } from '../lib/read'
import { settle } from '../lib/result'
import { logFailure } from './best-effort'
import { pruneDelegatedCommits } from './delegated-commits'
import { pruneLayerHosts } from './delegation-host'
import { withLayerLock } from './delegation-memory'
import { readRecordsCommonDir, layerPath, layerBuckets } from './delegation-records'
import type { EnginePort } from './engine-port'
import { pruneGateClaims } from './gate-record'
import { sweepMailStaging } from './mailbox'
import { temporaryExpiryMs, tickMs } from './timing'

/**
 * Prunes the delegation layer's own records at its tick: expired temporary files in its buckets and in the mailboxes' staging, gate claims
 * and delegated commits that outlived their use, the stall watchdog's and the monitor's records of gone coordinators and read mail, and
 * the host and Stop records of ended sessions no spawn record names, and the layer logs of units no longer declared. The core's pruning
 * touches none of these buckets.
 * @param port - The engine calls of the tick.
 * @returns Once swept; outside a repository, or with an unreadable common directory, nothing is removed.
 */
export async function pruneLayerRecords(port: EnginePort): Promise<void> {
  const read = await readRecordsCommonDir(port)
  if (read.kind !== 'found') return
  const common = read.value
  const expiry = await port.now() - temporaryExpiryMs
  await withLayerLock(async () => {
    await pruneGateClaims(port)
    await pruneDelegatedCommits(port)
    await pruneTemporaryFiles(port, common, expiry)
    await sweepMailStaging(port, common, expiry)
    await pruneRung(port, common)
    await pruneScopedStalls(port, common)
    await pruneLayerHosts(port, common)
    await pruneUnitLogs(port, common)
  })
}

/**
 * Removes a unit's layer log once op 1 answers that the unit it names has no declaration, released or retired, as the core removes its
 * own log; a log that cannot be read, that names no unit, or whose declaration cannot be read, is kept.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once swept.
 */
async function pruneUnitLogs(port: EnginePort, common: string): Promise<void> {
  const listed = await settle(port.files.list(layerPath(common, 'dlog')))
  // read site: delegation-pruning.pruneUnitLogs.listing
  // why: the bucket exists only once a unit logged a layer event, and a listing that fails removes nothing.
  if (!listed.isOk) return
  for (const { name } of listed.value.filter(entry => /^[0-9a-f]+\.jsonl$/.test(entry.name))) {
    const path = layerPath(common, 'dlog', name)
    const text = await settle(port.files.read(path))
    // read site: delegation-pruning.pruneUnitLogs.read
    // why: a log that cannot be read names no unit to judge, so it is kept.
    const unit = text.isOk ? text.value.split('\n').map(readLoggedUnit).find(identity => identity !== null) : undefined
    if (!unit) continue
    const declaration = (await port.readFlow({ form: 'unit', identity: unit, fields: ['unit.declaration'] }))['unit.declaration']
    if (declaration?.kind === 'absent') logFailure(port, 'layer log delete', hasExitedZero(await removeFile(port.processes, path)))
  }
}

/**
 * Reads the unit a layer log line names; a line cut past the byte cap names none.
 * @param line - The line.
 * @returns The unit, or null.
 */
function readLoggedUnit(line: string): Identity | null {
  const parsed = parseJson(line)
  const value = parsed.isOk ? parsed.value : null
  return isRecord(value) && isNonEmptyString(value.branch) && Array.isArray(value.issues) && value.issues.every(isIssueNumber)
    ? { branch: value.branch, issues: value.issues } : null
}

/**
 * Removes the expired temporary files a layer record write left at the top of each of its buckets.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @param expiry - The time before which a temporary file has expired.
 * @returns Once swept.
 */
async function pruneTemporaryFiles(port: EnginePort, common: string, expiry: number): Promise<void> {
  for (const bucket of layerBuckets) {
    const listed = await settle(port.files.list(layerPath(common, bucket)))
    // read site: delegation-pruning.pruneTemporaryFiles
    // why: the bucket directory may not exist yet, and a listing that fails removes nothing.
    if (!listed.isOk) continue
    for (const { name, mtimeMs } of listed.value) {
      if (/^\.tmp-[^/\\]+-\d+(?:\.lock|\.stamp|\.live)?$/.test(name) && mtimeMs < expiry) {
        logFailure(port, 'orphan file delete', hasExitedZero(await removeFile(port.processes, layerPath(common, bucket, name))))
      }
    }
  }
}

/**
 * Removes the stall watchdog's records that belong to one coordinator once that coordinator's scope record is gone: its pause record, and
 * each unit's idle period and owed inform it keeps; a record whose coordinator cannot be read, or whose scope record's absence cannot be
 * proven, is kept.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once swept.
 */
async function pruneScopedStalls(port: EnginePort, common: string): Promise<void> {
  // why: the bucket exists only once a stall was reported or a watchdog paused.
  const listed = await settle(port.files.list(layerPath(common, 'stalls')))
  if (!listed.isOk) return
  for (const { name } of listed.value) {
    const paused = /^paused-(.+)\.json$/.exec(name)?.[1]
    // read site: delegation-pruning.pruneScopedStalls
    // why: a record whose coordinator cannot be read names no scope to judge, so it is kept.
    const kept = /^\d+\.(?:idle|inform)\.json$/.test(name) ? matchRead(await readJsonFile(port.files, layerPath(common, 'stalls', name)),
      { found: value => value, absent: () => undefined, unreadable: () => undefined }) : undefined
    const coordinator = paused ?? (isRecord(kept) && typeof kept.coordinator === 'string' && kept.coordinator ? kept.coordinator : undefined)
    if (coordinator && await isAbsent(port.files, layerPath(common, 'delegation', `${coordinator}.json`))) {
      logFailure(port, 'stall record delete', hasExitedZero(await removeFile(port.processes, layerPath(common, 'stalls', name))))
    }
  }
}

/**
 * Removes the coordinator monitor's markers it no longer needs: a mail marker once that mail is in no new/ and the marker is older than a
 * tick, and a heartbeat once its session's scope record is gone.
 * @param port - The engine calls.
 * @param common - The git common directory.
 * @returns Once swept.
 */
async function pruneRung(port: EnginePort, common: string): Promise<void> {
  // why: the bucket exists only once a coordinator's monitor rang or beat.
  const markers = await settle(port.files.list(layerPath(common, 'rung')))
  if (!markers.isOk || !markers.value.length) return
  // why: a mailbox that cannot be listed keeps its markers, since its mail may still be unread.
  const boxes = await settle(port.files.list(layerPath(common, 'mail')))
  if (!boxes.isOk) return
  const unread = (await Promise.all(boxes.value.map(({ name }) => port.files.list(layerPath(common, 'mail', `${name}/new`)).then(entries => entries.map(entry => entry.name),
    async () => await isAbsent(port.files, layerPath(common, 'mail', `${name}/new`)) ? [] : null))))
  if (unread.includes(null)) return
  const waiting = new Set(unread.flat())
  const now = await port.now()
  for (const { name, mtimeMs } of markers.value) {
    const session = /^heartbeat-(.+)$/.exec(name)?.[1]
    const isDone = session ? await isAbsent(port.files, layerPath(common, 'delegation', `${session}.json`))
      : /^.+\.\d+$/.test(name) && !waiting.has(`${name}.json`) && now - mtimeMs > tickMs
    if (isDone) logFailure(port, 'rung marker delete', hasExitedZero(await removeFile(port.processes, layerPath(common, 'rung', name))))
  }
}
