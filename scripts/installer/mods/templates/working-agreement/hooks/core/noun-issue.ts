import type { WorkingAgreementIssueArgs, WorkingAgreementIssueWrite } from '../../types'
import { triageLabels } from '../domain/issue-fields'
import { isStopped } from '../domain/outcome'
import { runIssueTool } from '../handlers/issues'
import { readIssueState } from './issue-write'
import { bindClaim, describeBinding } from './produced'
import type { EnginePort } from './engine-port'

/**
 * Answers op 5: writes to GitHub through the issue tools' own guards and write, refusing first, with no gh write, an issue whose
 * triage differs from the one the caller expects.
 * @param port - The engine calls of the noun's hook.
 * @param args - The issue tool, its fields and the triage expected, if any.
 * @returns Refused before any gh write; not applied when gh ran and changed nothing; applied, with the created number for a create; or
 * unknown when part of it may have landed.
 */
export async function writeThroughIssueTool(port: EnginePort, args: WorkingAgreementIssueArgs): Promise<WorkingAgreementIssueWrite> {
  const number = typeof args.fields.number === 'number' ? args.fields.number : undefined
  if (args.expectTriage !== undefined && number !== undefined) {
    const read = await readIssueState(port.processes, number)
    if (!read.isOk) return { kind: 'refused', text: `#${number}'s triage is unknown (${read.error}), so it is not written; check \`gh issue view ${number}\`` }
    const triage = read.value.labels.find(label => triageLabels.includes(label)) ?? null
    if (triage !== args.expectTriage) return { kind: 'refused', text: `#${number} is ${triage ?? 'untriaged'}, not ${args.expectTriage ?? 'untriaged'}, so it is not written; read it again and decide anew` }
  }
  const sent = { isWrite: false }
  const watched: EnginePort['processes'] = { ...port.processes, run: (commandLine, options) => {
    if (isGhWrite(commandLine)) sent.isWrite = true
    return port.processes.run(commandLine, options)
  } }
  const { result, written, bind } = await runIssueTool({ ...port, processes: watched }, args.tool, args.fields)
  const binding = bind ? describeBinding(bind.flow, bind.number, await bindClaim(port, bind.writeId, bind.number)) : ''
  const created = args.tool === 'issue_create' && written ? { number: written } : {}
  if (result.isOk) return { kind: 'applied', text: `${result.value}${binding}`, ...created }
  if (isStopped(result) || 'isUnknown' in result) return { kind: 'unknown', text: `${result.error}${binding}`, ...created }
  return { kind: sent.isWrite ? 'not applied' : 'refused', text: `${result.error}${binding}` }
}

/**
 * Tells whether a gh command line writes to GitHub: an issue or label command other than a read, or an API call whose method is not
 * GET, a GraphQL mutation, or a REST call with fields and no method, which gh sends as a POST.
 * @param commandLine - The command line.
 * @returns Whether it writes.
 */
function isGhWrite(commandLine: string[]): boolean {
  // why: a verb list, not gh's own classification, so a write verb the issue path starts using must be added here.
  const [command, noun, verb] = commandLine
  // why: gh takes flags before the endpoint too, as in gh api -X POST <path>.
  const args = commandLine.slice(2)
  if (command !== 'gh') return false
  if (noun === 'issue' || noun === 'label') return !['view', 'list', 'status'].includes(verb ?? '')
  if (noun !== 'api') return false
  const flag = args.findIndex(word => word === '-X' || word === '--method')
  const method = flag >= 0 ? args[flag + 1] : args.find(word => /^(-X.|--method=)/.test(word))?.replace(/^(-X|--method=)/, '')
  if (method) return method.toUpperCase() !== 'GET'
  if (args.includes('graphql')) return args.some(word => /\bmutation\b/.test(word))
  return args.some(word => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(word))
}
