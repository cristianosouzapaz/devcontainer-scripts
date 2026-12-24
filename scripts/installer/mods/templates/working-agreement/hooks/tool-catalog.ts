import type { EngineInterface, ToolSpec } from 'claude-code'
import { issueNumber, issueToolSchemas } from './domain/issue-fields'
import type { ToolClass } from './core/engine-port'

/** The class each registered tool declared at its registration, by its name without the mod's prefix; the only list of tool classes. */
export const toolClasses = new Map<string, ToolClass>()

/**
 * Registers one of the mod's tools with the class it declares, which the catalog map records first, so every registration names its class.
 * @param $ - The engine's tool surface.
 * @param toolClass - The tool's class, read or write.
 * @param spec - The tool as the engine takes it.
 * @returns Once the engine registered it; rejects, registering nothing, for a class other than read or write or one that changes.
 */
export async function registerTool($: Pick<EngineInterface, 'tool'>, toolClass: ToolClass, spec: ToolSpec): Promise<void> {
  const held = toolClasses.get(spec.name)
  // why: the class decides what a copy that is not live refuses, so a value the type cannot stop at run time refuses the registration.
  if (toolClass !== 'read' && toolClass !== 'write') throw new Error(`tool ${spec.name} declares the class ${String(toolClass)}, not read or write`)
  if (held && held !== toolClass) throw new Error(`tool ${spec.name} declares the class ${toolClass} after ${held}`)
  toolClasses.set(spec.name, toolClass)
  await $.tool.register(spec)
}

/**
 * Registers the `/flow` command and the core's tools with the engine.
 * @param $ - The hook's engine interface.
 */
export async function registerSurface($: EngineInterface): Promise<void> {
  // why: /flow status must answer while a mail turn runs; the subcommands that change this session's own state refuse mid-turn in the handler.
  await $.command.register({
    name: 'flow',
    immediate: true,
    description: 'Working agreement: open the pane; status | progress | setup-labels | handoff [cancel] | trivial | follow-up #n | skip <step> <reason> | approve <comment-url> | approve verify (shows the config and its terminal approval command)',
    argumentHint: '[status|progress|setup-labels|handoff [cancel]|trivial|follow-up #n|skip <step> <reason>|approve <comment-url>|approve verify [id]]',
  })
  await registerTool($, 'write', {
    name: 'run',
    isDeferred: false,
    description: 'Runs an argv for Diagnose, recording red/green evidence. Red/green runs made through Bash never count.',
    inputSchema: {
      type: 'object', properties: { argv: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
      required: ['argv'], additionalProperties: false,
    },
  })
  await registerTool($, 'write', {
    name: 'verify',
    isDeferred: false,
    description: "Runs commands selected from .claude/working-agreement.json for the unit's change. Verify counts only through this tool.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await registerTool($, 'write', {
    name: 'declare_flow',
    isDeferred: false,
    description:
      'Declare the AGENTS.md flow of this session before its first flow step (triage, to-spec, diagnosing-bugs…) or the first write in the repository; ' +
      'when the session starts from an issue, read it and classify it. ' +
      'flow: large-feature | small-feature | fix | close-out. issues: the GitHub issue numbers this unit of work resolves ' +
      '(omit when the flow will create its issue: Small feature via /to-spec, Fix via /triage, Large feature via /to-tickets). ' +
      'If unsure which flow fits, ask the user with a multiple-choice question first. ' +
      'Trivial change and Follow-up are declared only by the user (/flow trivial, /flow follow-up #n): if a change looks trivial, tell the user and ask them to declare it.',
    inputSchema: {
      type: 'object',
      properties: {
        flow: { type: 'string', enum: ['large-feature', 'small-feature', 'fix', 'close-out'] },
        issues: { type: 'array', items: issueNumber },
      },
      required: ['flow'],
    },
  })
  await registerTool($, 'write', {
    name: 'issue_create',
    isDeferred: false,
    description: 'The only way to create a GitHub issue (raw gh issue/label writes are denied): checks title, body sections, triage label, type, priority and assignee ' +
      'against .claude/working-agreement.json and the live labels, sets parent and blocked-by natively, and reads the issue back.',
    inputSchema: issueToolSchemas.issue_create,
  })
  await registerTool($, 'write', {
    name: 'issue_edit',
    isDeferred: false,
    description: 'The only way to edit a GitHub issue: replaces title or body (kind with sections), swaps the triage, type or priority label, adds labels, assignees, ' +
      'parent, milestone and blocked-by, removes them through the remove* fields, or reopens (state: open); the issue must still carry every required field. ' +
      'Adding and removing the same thing in one call is refused; the edit is read back, and the result names every change it applied, or says nothing changed.',
    inputSchema: issueToolSchemas.issue_edit,
  })
  await registerTool($, 'write', {
    name: 'issue_close',
    isDeferred: false,
    description: 'The only way to close a GitHub issue, with its state reason and an optional closing comment; reads the issue back.',
    inputSchema: issueToolSchemas.issue_close,
  })
  await registerTool($, 'write', {
    name: 'issue_comment',
    isDeferred: false,
    description: 'The only way to comment on a GitHub issue of this repository.',
    inputSchema: issueToolSchemas.issue_comment,
  })
  await registerTool($, 'write', {
    name: 'milestone',
    isDeferred: false,
    description: 'The only way to create or close a GitHub milestone, by title. create takes an optional description and due date (YYYY-MM-DD) ' +
      'and refuses a title already taken; close refuses a milestone that still has open issues and lists them. Both read the milestone back.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'close'] }, title: { type: 'string', minLength: 1 },
      description: { type: 'string', minLength: 1 }, dueOn: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } }, required: ['action', 'title'], additionalProperties: false },
  })
}
