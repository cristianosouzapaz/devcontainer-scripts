import type { VerifyEvidence, VerifyRecord } from '../../types'
import { parseVerifyEvidence } from '../domain/records'
import { isAbsent } from '../lib/files'
import { readJson } from '../lib/json'
import { readGitOutput } from '../lib/git'
import type { EnginePort } from './engine-port'
import { readCommonDir, recordsPath } from './record-paths'
import { changedPaths, coversSelection } from './verify-config'
import type { ConfigResult } from './config-reader'

/** A selected command a gate answers from a green record on a tree the top builds on, instead of running it. */
type ReusedCommand = NonNullable<VerifyRecord['reused']>[number]

/** What a gate runs and what it answers from earlier gate records. */
export interface ReusePlan { run: string[][]; reused: ReusedCommand[] }

/** The facts a reuse plan is judged from: the commit gated, the parent's tip, the top's tree, its approved config and its selection. */
interface ReuseFacts {
  target: string
  base: string
  tree: string
  loaded: Pick<Extract<ConfigResult, { kind: 'valid' }>, 'config' | 'blob'>
  commands: string[][]
}

/** One selected command to judge, with the top's tree, the candidate trees, the gate records on them and the config. */
interface CommandJudgement {
  argv: string[]
  tree: string
  trees: string[]
  records: VerifyRecord[]
  config: ReuseFacts['loaded']['config']
}

/** A change under these paths may change how any command runs, so it stops every reuse. */
const runnersGlob = 'test/runners/**'

/**
 * Plans a gate's commands: each selected command that is not an `always` one is answered by the first tree, from the top down through
 * the commits the top holds beyond the parent's tip, holding a gate record of that command under the same config; it is reused when that
 * record is green and nothing the command's rules match, and nothing under the runners, changed from that tree to the top.
 * @param port - The engine calls.
 * @param facts - The commit gated, the parent's tip, the top's tree, its config and its selection.
 * @returns The commands to run, in selection order, and the reused ones with their tree and run id.
 */
export async function planReuse(port: EnginePort, facts: ReuseFacts): Promise<ReusePlan> {
  const { tree, loaded: { config, blob }, commands } = facts
  const trees = await readCandidateTrees(port, facts)
  const records = trees.length ? await readGateRecords(port, blob, new Set(trees)) : []
  const plan: ReusePlan = { run: [], reused: [] }
  for (const argv of commands) {
    const reused = await judgeCommand(port, { argv, tree, trees, records, config })
    if (reused) plan.reused.push(reused)
    else plan.run.push(argv)
  }
  return plan
}

/**
 * Judges one selected command: the newest record covering it on the first candidate tree holding one decides.
 * @param port - The engine calls.
 * @param judged - The command, the top's tree, the candidate trees, the gate records on them and the config.
 * @returns The reuse, or null when the command runs.
 */
async function judgeCommand(port: EnginePort, judged: CommandJudgement): Promise<ReusedCommand | null> {
  const { argv, tree, trees, records, config } = judged
  if (config.always.some(always => coversSelection([argv], [always]))) return null
  const paths = [...new Set(config.rules.filter(rule => coversSelection([argv], [rule.run])).flatMap(rule => rule.paths))]
  if (!paths.length) return null
  const covering = records.filter(record => coversSelection(record.commands, [argv]))
  const from = trees.find(candidate => covering.some(record => record.tree === candidate))
  // why: the newest record on the deciding tree answers, so an older green never stands for a newer red on the same tree.
  const decider = covering.filter(record => record.tree === from).sort((a, b) => b.at - a.at)[0]
  if (!from || decider?.outcome.kind !== 'pass') return null
  if (from !== tree && (await changedPaths(port, from, tree, [...paths, runnersGlob])).length) return null
  return { argv, tree: from, runId: decider.runId }
}

/**
 * Lists the trees a gate may reuse from: the top's own first, then those of the commits the top holds beyond the parent's tip, newest first.
 * @param port - The engine calls.
 * @param facts - The commit gated, the parent's tip and the top's tree.
 * @returns The trees, each once, or none when the commits cannot be read.
 */
async function readCandidateTrees(port: EnginePort, facts: Pick<ReuseFacts, 'target' | 'base' | 'tree'>): Promise<string[]> {
  const listed = await readGitOutput(port.processes, ['log', '--topo-order', '--format=%T', facts.target, '--not', facts.base])
  return listed === null ? [] : [...new Set([facts.tree, ...listed.split('\n').filter(Boolean)])]
}

/**
 * Reads the single-command gate records on the candidate trees under one config.
 * @param port - The engine calls.
 * @param blob - The config blob.
 * @param trees - The candidate trees.
 * @returns The records; none when no repository holds the store, its directory is absent or the common directory cannot be read, which
 * reuses nothing.
 * @throws When the store or a record in it cannot be read, so the gate reuses nothing and runs every command.
 */
async function readGateRecords(port: EnginePort, blob: string, trees: Set<string>): Promise<VerifyRecord[]> {
  const read = await readCommonDir(port)
  // read site: gate-reuse.readGateRecords
  if (read.kind !== 'found') return []
  const dir = recordsPath(read.value, 'v')
  // why: evidence is keyed by a hash of its content, so a tree's records are found only by reading the store; an index by tree is the upgrade once that read is slow.
  const entries = await port.files.list(dir).catch(async (error: unknown) => {
    if (await isAbsent(port.files, dir)) return []
    throw error
  })
  const names = entries.map(entry => entry.name)
  const parsed = await Promise.all(names.filter(name => name.endsWith('.json')).map(async name => parseVerifyEvidence(await readJson(port.files, `${dir}/${name}`))))
  return parsed.filter((evidence): evidence is VerifyEvidence => !!evidence).map(evidence => evidence.run)
    .filter(run => run.stage === 'gate' && run.configBlob === blob && run.commands.length === 1 && trees.has(run.tree))
}
