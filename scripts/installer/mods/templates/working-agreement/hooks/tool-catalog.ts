import type { EngineInterface } from 'claude-code'
import { issueNumber, issueToolSchemas } from './domain/issue-fields'
import { costs } from './domain/review-table'
import { efforts } from './core/spawn-record'
import { sendKinds } from './domain/mail-reply'
import { choiceRelayLimit, relayContract } from './domain/user-step'

const fullSha = { type: 'string', pattern: '^[0-9a-f]{40}$' }
// why: the step tools promise the same terms, so one text keeps the three descriptions from drifting apart.
const termsContract = ' The tool records its own delegated decision, checks first, then post, record, label (a required decision only), then relay: the mod writes its Question '
  + 'and Choice from the action, you give alternatives, reason and cost. A call refused by a check posts nothing; a post whose outcome is unknown stops before relaying; '
  + 'a failure after the post names which of post, record and label landed, and relays nothing. The unit\'s agent is shown that Choice verbatim with the step, '
  + `and its mod checks the step against the decision's record; a Choice over ${choiceRelayLimit} characters is refused before posting. `
  + 'The result says "decision posted, step relayed; the outcome comes in the done": the unit\'s mod records the decision applied, not applied (refused before any effect) or unknown.'

// why: these tools address a unit by its issue and touch no GitHub record, so their description is the only place a coordinator learns which issues they serve.
const scopeOnly = ' It acts only on an issue of this coordinator\'s delegation scope and refuses any other, naming why: the issue is not in the scope, is only a '
  + 'sub-issue of a scoped issue, or the scope or its parent cannot be read.'

// why: the step tools take the same decision fields, so one schema keeps them from drifting apart.
const decisionFields = {
  alternatives: { type: 'string', minLength: 1, description: 'The alternatives considered, the decision\'s Alternatives considered.' },
  cost: { type: 'string', enum: costs, description: 'The cost of going back. A routine action declared at medium or high is required, so the user reviews it.' },
}

/**
 * Registers the `/flow` command and the mod's tools with the engine.
 * @param $ - The hook's engine interface.
 */
export async function registerSurface($: EngineInterface): Promise<void> {
  await $.command.register({
    name: 'flow',
    description: 'Working agreement: open the pane; status | report | progress | inbox [answer <id> <letter|no> [words]] | coordinate | delegate [#n …|triage #n …|stop] | retire #n [id] | setup-labels | handoff [cancel] | trivial | follow-up #n | skip <step> <reason> | lift | approve <comment-url> | approve verify (shows the config and its terminal approval command)',
    argumentHint: '[status|report|progress|inbox [answer <id> <letter|no> [words]]|coordinate|delegate [#n …|triage #n …|stop]|retire #n [id]|setup-labels|handoff [cancel]|trivial|follow-up #n|skip <step> <reason>|lift|approve <comment-url>|approve verify [id]]',
  })
  await $.tool.register({
    name: 'run',
    isDeferred: false,
    description: 'Runs an argv for Diagnose, recording red/green evidence. Red/green runs made through Bash never count.',
    inputSchema: {
      type: 'object', properties: { argv: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
      required: ['argv'], additionalProperties: false,
    },
  })
  await $.tool.register({
    name: 'verify',
    isDeferred: false,
    description: "Runs commands selected from .claude/working-agreement.json for the unit's change. Verify counts only through this tool.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await $.tool.register({
    name: 'declare_flow',
    isDeferred: false,
    description:
      'Declare the AGENTS.md flow of this session before its first flow step (grilling, to-spec, triage…) or the first write in the repository; ' +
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
  await $.tool.register({
    name: 'suggest_coordinate',
    isDeferred: false,
    description: 'When the user asks for a manager or coordinator session, pre-fills /flow coordinate in their prompt box. ' +
      'The role is set only when the user submits it; a coordinator never writes in the repository.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await $.tool.register({
    name: 'suggest_delegate',
    isDeferred: false,
    description: 'When the user says they delegate, pre-fills /flow delegate with the issues they named (none: the issues this coordinator creates) in their prompt box. ' +
      'Coordinator only; nothing is delegated until the user submits it.',
    inputSchema: { type: 'object', properties: { issues: { type: 'array', items: issueNumber } }, additionalProperties: false },
  })
  await $.tool.register({
    name: 'merge_child',
    isDeferred: false,
    description: 'Coordinator only, under delegation: merges finished child units\' branches (child with tip, or children: up to 3 { branch, tip } sharing one parent, stacked in order) into the parent branch they were cut from — '
      + 'tip is required: the full 40-hex SHA the review\'s GO named, never one taken from the unit\'s done line or a fresh git rev-parse of the branch; a branch no longer at its tip is refused with nothing changed unless its parent already holds it, and only the given commits are merged — '
      + 'a child whose tip does not descend from its unit\'s recorded base, or whose descent cannot be read, is refused — '
      + 'each child lands as its own merge commit onto the commit below it, never a fast-forward, refused on conflict — '
      + 'moving the parent only inside a call, by a compare-and-set from the tip the call read, to the top of the stack the call built, once a gate-stage Verify pass is recorded on that exact tree (a unit\'s own pass does not count). '
      + 'Without that pass the call queues the stack\'s gate and answers at once: the coordinator\'s tick starts it within a minute and runs it in the background through the Verify queue, '
      + 'and its outcome comes as a message in your own mailbox, naming the children to call merge_child with again (by branch@tip); that call finds the recorded pass and moves the parent. '
      + 'A red gate is bisected by prefix: the culprit is named with the failing command, its output tail and its log, for the coordinator to relay to that child\'s unit, and the outcome names the green prefix to merge; '
      + 'a prefix names a culprit only when it failed on the same command as the top, and one red on another command names none, giving both commands with their output tails. '
      + 'A gate command that exits 75 (it failed only on per-test timeouts) or hits the gate\'s deadline is not verified, at the top or at a prefix: no child is named, no evidence is written and nothing merges; '
      + 'you may then call merge_child again once for the same stack, and a second not-verified outcome goes to the user, since the mod never runs a gate again by itself. '
      + 'One gate is pending per parent: the same children queue nothing, another stack is refused until the gated children are recalled, and a finished gate\'s outcome is answered by the next call on its parent. '
      + 'plan shows each gate. A queued gate has no cancel, and Esc does not stop it; a gate whose session reloaded the mod or ended is settled by a coordinator\'s tick as not finished, with nothing merged. Records the merges as delegated. '
      + 'Refused for a pair the mod does not know; a merge into the default branch is always the user\'s. '
      + 'The scope and each pair\'s coverage are judged once per call, at its start, from native parents read fresh from GitHub; '
      + 'a parent that cannot be read refuses the call, naming the read, with nothing merged. '
      + 'The mod never applies the delivered label: after integrating a branch that also delivered another issue\'s work, add delivered to that issue with issue_edit.',
    inputSchema: { type: 'object', properties: {
      child: { type: 'string', minLength: 1 },
      tip: fullSha,
      children: { type: 'array', items: { type: 'object', properties: { branch: { type: 'string', minLength: 1 }, tip: fullSha },
        required: ['branch', 'tip'], additionalProperties: false }, minItems: 1, maxItems: 3 },
    }, additionalProperties: false },
  })
  await $.tool.register({
    name: 'commit',
    isDeferred: false,
    description: 'Delegated unit only: commits unsigned on the unit\'s own branch checked out here, and records it as delegated; Bash git commit is refused in a delegated unit. '
      + 'With paths, it first stages exactly those files itself, so no git add is needed; it refuses, staging and committing nothing, a path whose real location is outside '
      + 'this worktree, a path with no change, or while another path is already staged. Without paths, it commits what is staged. Never pushes.',
    inputSchema: { type: 'object', properties: { message: { type: 'string', minLength: 1 },
      paths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, description: 'The changed files to stage and commit, relative to the worktree\'s top level or absolute.' } },
    required: ['message'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'merge_parent',
    isDeferred: false,
    description: 'Delegated unit only, when the coordinator asks for it: merges the parent branch\'s current tip into the unit\'s own branch checked out clean here, '
      + 'unsigned and recorded as delegated, so merge_child then merges the child cleanly; on a conflict it names the paths and leaves the merge in progress: '
      + 'resolve, git add, then conclude it with the commit tool. Run Verify on the merged tree. Never rebases or pushes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await $.tool.register({
    name: 'issue_create',
    isDeferred: false,
    description: 'The only way to create a GitHub issue (raw gh issue/label writes are denied): checks title, body sections, triage label, type, priority and assignee ' +
      'against .claude/working-agreement.json and the live labels, sets parent and blocked-by natively, and reads the issue back. A coordinator\'s create with a triage ' +
      'only the triage hand-over allows needs alternatives, reason and cost: it creates the issue, then posts that triage as a required delegated decision (owed and retried if the post fails).',
    inputSchema: issueToolSchemas.issue_create,
  })
  await $.tool.register({
    name: 'issue_edit',
    isDeferred: false,
    description: 'The only way to edit a GitHub issue: replaces title or body (kind with sections), swaps the triage, type or priority label, adds labels, assignees, ' +
      'parent, milestone and blocked-by, removes them through the remove* fields, or reopens (state: open); the issue must still carry every required field. ' +
      'Adding and removing the same thing in one call is refused; the edit is read back, and the result names every change it applied, or says nothing changed. A coordinator\'s delegated triage (a change only the ' +
      'triage hand-over allows) or edit of a delegated issue\'s body needs alternatives, reason and cost, one per call: after every check it posts a required delegated decision, ' +
      'records and labels it, then edits, and records the decision applied, not applied or unknown.',
    inputSchema: issueToolSchemas.issue_edit,
  })
  await $.tool.register({
    name: 'issue_close',
    isDeferred: false,
    description: 'The only way to close a GitHub issue, with its state reason and an optional closing comment, which may not start with "## Delegated"; reads the issue back.',
    inputSchema: issueToolSchemas.issue_close,
  })
  await $.tool.register({
    name: 'issue_comment',
    isDeferred: false,
    description: 'The only way to comment on a GitHub issue of this repository; a coordinator\'s GitHub write channel. ' +
      'A body whose first line is "## Delegated decision" must carry ### Question, ### Alternatives considered, ### Choice, ### Reason, ### Cost of going back (low, medium or high), ' +
      'is required, and puts the delegated-review label on the issue; a ### Review section and a "## Delegated decision closed" comment are the mod\'s and refused here. ' +
      'Approvals, skips, follow-ups, retirements, delegated triage and delegated body edits record their own decision through their tools: never post one for them here. ' +
      'The user reviews each decision with a body whose first line is "## Delegated review", carrying ### Decision (the decision comment\'s URL) and ### Outcome ' +
      '(confirmed, follow-up #<issue>, fix #<issue>, superseded <later decision URL on the issue>, or not applied when this clone records it so); once no open decision ' +
      '(required, neither reviewed nor closed) remains, the label comes off, and is put back if a re-read finds one. A review is refused from the coordinator, a delegated unit, or a session whose delegation scope cannot be read.',
    inputSchema: issueToolSchemas.issue_comment,
  })
  await $.tool.register({
    name: 'milestone',
    isDeferred: false,
    description: 'The only way to create or close a GitHub milestone, by title; not available to the coordinator. create takes an optional description and due date (YYYY-MM-DD) ' +
      'and refuses a title already taken; close refuses a milestone that still has open issues and lists them. Both read the milestone back.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'close'] }, title: { type: 'string', minLength: 1 },
      description: { type: 'string', minLength: 1 }, dueOn: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } }, required: ['action', 'title'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'spawn',
    isDeferred: false,
    description: 'Coordinator only: starts the unit session of an issue in its own herdr worktree on branch <type>/<n>-<title slug> (<n>-<title slug> without a Conventional Commit prefix), ' +
      'from the default branch, or from the branch of its one open blocker once that blocker\'s unit is finished or integrated; a sub-issue of an issue with a unit branch starts from that branch\'s tip, ' +
      'its parent issue never waited on as a blocker, and held while that parent is delegated and has no unit branch yet. Idempotent: a live session is reused, ' +
      'a worktree without one is reopened and its session resumed. Refused beyond the configured cap of concurrent units. ' +
      'instructions: the unit-specific rules, appended verbatim to the start prompt so its first turn starts with them; a unit already prompted does not get them. ' +
      'model and effort: your own judgement of what this unit needs, with a one-line reason; omitting both pins this coordinator\'s default model (recorded and passed as --model at every start) ' +
      'and passes no effort override, which is also the strong choice. ' +
      'Pick a cheaper model or a lower effort only for work that is fully specified and routine; anything with open design questions or security weight keeps the defaults. ' +
      'The choice is recorded, shown in plan, and kept on every resume; a unit that fails Verify twice in a row is escalated by the mod to this coordinator\'s model, with effort high when it ran on low or medium.',
    inputSchema: { type: 'object', properties: { number: issueNumber, instructions: { type: 'string' },
      model: { type: 'string', minLength: 1, description: 'A model name or alias the claude CLI accepts; checked before anything starts.' },
      effort: { type: 'string', enum: [...efforts] },
      reason: { type: 'string', minLength: 1, description: 'One line: why this unit gets that model or effort. Required with either.' } },
    required: ['number'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'escalate_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: raises a unit below the escalation target to it, keeping its whole '
      + 'conversation. The target is this coordinator\'s model, with effort high when the unit ran on low or medium; it is published in the delegation scope first, '
      + 'so the unit judges against it too. The mod closes its idle session and resumes it, records the new level, which every later start passes, and says so. A unit that works is escalated once it is idle, never mid-turn. '
      + 'Use it when the unit meets a need its level was not picked for, such as an unexpected design decision; routine decisions do not call for it.',
    inputSchema: { type: 'object', properties: { number: issueNumber, reason: { type: 'string', minLength: 1, description: 'Why the unit needs more capability.' } },
      required: ['number', 'reason'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'dismiss_dialog',
    isDeferred: false,
    description: 'Coordinator only: clears the dialog a stall report named in a unit\'s pane by sending Esc, the only key the mod ever sends. Refused unless the report '
      + 'named that dialog, the dialog catalogue allows Esc on it, and the pane, read again just before acting, still shows it. Never sent to a dialog whose Esc has a '
      + 'side effect, such as the auto-mode setup offer, nor to one the catalogue does not know: those are the user\'s to answer in the unit\'s pane.' + scopeOnly,
    inputSchema: { type: 'object', properties: { number: issueNumber,
      dialog: { type: 'string', minLength: 1, description: 'The dialog\'s catalogue id, as the stall report names it.' },
      key: { type: 'string', enum: ['Escape'], description: 'The key to send; Escape is the only one, and the default.' } },
    required: ['number', 'dialog'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'plan',
    isDeferred: false,
    description: 'Coordinator only, read-only: for each delegated issue lists its native parent and whether that parent has a unit branch, its open blockers and their unit states (none, working, finished, integrated), '
      + 'its own unit state, its unit\'s model, effort, reason and the base it was cut from, and whether spawn would start it now and from which branch, by spawn\'s own rules, the cap included; issues that can start now come first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await $.tool.register({
    name: 'unit_prompt',
    isDeferred: false,
    description: 'Coordinator only: sends a message to the unit session of an issue through its mailbox; the unit\'s own session reads it at its next prompt '
      + 'or turn end, and an idle unit starts a turn for it. kind: inform (the default) for information, assign for new work, cancel to stop the unit\'s open work, '
      + 'the text its reason: its tools but send are denied until it replies done, and a cancel is refused when it owes no assign or still owes one. A text starting with / is refused, '
      + 'since a message runs no command: ask for a skill in plain text; a user\'s /flow approve, skip or follow-up goes through approve_unit, skip_unit or follow_up_unit. '
      + 'expects: step:<id>, a step of the unit\'s flow, on an assign only; an assign delivered while the unit is at another step is never shown to it: '
      + `a stale assign is dead-lettered to the user and you are told.${scopeOnly}`,
    inputSchema: { type: 'object', properties: { number: issueNumber, text: { type: 'string', minLength: 1 }, kind: { type: 'string', enum: ['inform', 'assign', 'cancel'] },
      expects: { type: 'string', pattern: '^step:[\\w-]+$', description: 'The unit step the message is written for, such as step:code; refused on a cancel or an inform.' } },
      required: ['number', 'text'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'send',
    isDeferred: false,
    description: 'Sends a typed message through the mailboxes; never type into another session\'s terminal. A delegated unit opens a conversation with its coordinator: '
      + 'question (a design gap or a ⛳, with its options and your proposal) or blocked (stopped on something only the coordinator or the user can lift). '
      + 'A unit reports anything else with an inform, which opens no conversation and takes no reply; it is refused while an assign or cancel is open, '
      + 'whose done carries the report instead, and never sent as a reply. '
      + 'A reply names the id of the message it answers in in_reply_to and goes back to that message\'s sender: answer to a question or a blocked, done to an assign or a cancel. '
      + 'Any other reply is refused, and a message is replied to once. Keep the body short; put long text in an issue comment and its URL in refs. '
      + 'A question lists its choices in options. A unit never addresses the user: a coordinator sends a unit\'s question only the user can answer on with '
      + 'to user and forward (its id; the body is your note), after which only the user answers it and you are told; or its own question with to user, issue and options. '
      + 'A question to the user needs at least two options, never expires, and its answer is information, never approval.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: [...sendKinds] }, body: { type: 'string', minLength: 1 },
      in_reply_to: { type: 'string', minLength: 1, description: 'The id of the message this answers; only for answer and done.' },
      refs: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'URLs or repository paths the body points to.' },
      options: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'A question\'s choices, labelled a, b, c… for the user.' },
      to: { type: 'string', enum: ['user'], description: 'Coordinator only: a question to the user\'s mailbox; left out, a unit\'s message goes to its coordinator.' },
      forward: { type: 'string', minLength: 1, description: 'With to user: the id of a unit\'s question to forward unchanged; the body is your note.' },
      issue: issueNumber },
    required: ['kind', 'body'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'unit_read',
    isDeferred: false,
    description: `Coordinator only: reads the recent terminal output of an issue's unit session.${scopeOnly}`,
    inputSchema: { type: 'object', properties: { number: issueNumber, lines: { type: 'integer', minimum: 1, maximum: 500 } }, required: ['number'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'approve_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: the only way to approve a delegated unit\'s diagnosis; unit_prompt refuses a literal /flow approve. '
      + 'Takes a typed message: kind approve, the unit\'s diagnosis comment URL, its recorded red command, any amendments, and the decision fields. Refused unless the unit\'s '
      + 'Diagnose waits for approval and the red was recorded before the diagnosis. Its decision\'s Choice is "/flow approve <diagnosis> on red <command>", then the amendments '
      + 'verbatim: an approval with no amendments at cost low is routine (marked in a ### Review section, no delegated-review label); any amendment, or a cost of medium or high, '
      + `makes it required. The unit's mod checks it again before it approves and answers with a done naming the outcome.${termsContract} ${relayContract}`,
    inputSchema: { type: 'object', properties: { number: issueNumber, kind: { type: 'string', enum: ['approve'] },
      diagnosis: { type: 'string', minLength: 1, description: 'The unit\'s diagnosis comment URL.' },
      red: { type: 'string', minLength: 1, description: 'The unit\'s recorded red command, argv joined by spaces, or its argv as JSON when that text matches more than one red.' },
      amendments: { type: 'string', minLength: 1, description: 'Every change to the approved fix, shown to the unit verbatim after the Choice; any amendment makes the decision required. Never put one anywhere else.' },
      ...decisionFields, reason: { type: 'string', minLength: 1, description: 'Why the diagnosis is approved, the decision\'s Reason.' } },
    required: ['number', 'kind', 'diagnosis', 'red', 'alternatives', 'reason', 'cost'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'skip_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: skips a step of a delegated unit\'s flow for the user, the only way to; unit_prompt refuses a literal /flow skip. '
      + 'Takes the step, the reason and the decision fields; its decision\'s Choice is "/flow skip <step>" and its Reason the reason, always required. The unit\'s mod checks it again before it skips '
      + `and answers with a done naming the outcome.${termsContract} ${relayContract}`,
    inputSchema: { type: 'object', properties: { number: issueNumber,
      step: { type: 'string', minLength: 1, description: 'The id of the step to skip, such as diagnose.' },
      reason: { type: 'string', minLength: 1, description: 'Why it is skipped: the skip\'s reason and the decision\'s Reason.' }, ...decisionFields },
    required: ['number', 'step', 'reason', 'alternatives', 'cost'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'follow_up_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: declares Follow-up on an issue in a delegated unit for the user, the only way to; unit_prompt refuses a literal /flow follow-up. '
      + 'Takes the follow-up\'s issue and the decision fields; its target issue must be in this coordinator\'s delegation scope too. Its decision\'s Choice is "/flow follow-up #<issue>", always required. The unit\'s mod checks it again before it '
      + `declares and answers with a done naming the outcome.${termsContract} ${relayContract}`,
    inputSchema: { type: 'object', properties: { number: issueNumber,
      issue: { ...issueNumber, description: 'The issue whose open PR the follow-up adds to.' },
      ...decisionFields, reason: { type: 'string', minLength: 1, description: 'Why, the decision\'s Reason.' } },
    required: ['number', 'issue', 'alternatives', 'reason', 'cost'], additionalProperties: false },
  })
  await $.tool.register({
    name: 'retire_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: retires the unit of an issue in its scope so a later spawn starts it fresh. The mod deletes none of its work: it closes the '
      + 'unit\'s session, keeps the branch tip as refs/retired/<n>/<timestamp>, moves the checkout aside to <worktree>.retired-<timestamp>, deletes the branch only while '
      + 'unmoved, writes the archive record, removes its records and transcript, then posts the retirement as a required delegated decision on the issue (Question, Alternatives '
      + 'and Choice written by the mod; a post that fails is owed, and the coordinator\'s tick retries it) and names the resume and '
      + 'reclaim commands. Refused, removing nothing, outside herdr, for a session that may still run with no workspace to close, for a '
      + 'workspace whose path differs from the branch\'s worktree, for a branch with no worktree whose session\'s checkout or a detached checkout remains, for a branch with a '
      + 'PR or merged into another branch, the calling session\'s own unit, and issues outside the scope, whose retirement is the user\'s /flow retire. A step that fails '
      + 'after something changed returns an error marked stopped, naming the steps done, where the checkout and branch are, and how to finish. Once its session\'s close '
      + 'ran, neither end is a refusal: a session that does not end stops it, naming the close, and an end herdr cannot read did not finish, naming what to check; '
      + 'both leave the checkout, branch and records untouched. A retirement never marks an issue delivered: before retiring the unit of an issue resolved '
      + 'without code, add delivered to it yourself with issue_edit.',
    inputSchema: { type: 'object', properties: { number: issueNumber, reason: { type: 'string', minLength: 1, description: 'Why the unit is redone: the decision\'s reason.' },
      cost: decisionFields.cost }, required: ['number', 'reason', 'cost'], additionalProperties: false },
  })
}
