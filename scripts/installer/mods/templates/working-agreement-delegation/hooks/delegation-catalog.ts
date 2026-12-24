import type { ToolSpec } from 'claude-code'
import { issueNumber } from './domain/issue-fields'
import { costs } from './domain/review-table'
import { efforts } from './core/spawn-record'
import { sendKinds } from './domain/mail-reply'
import { choiceRelayLimit, relayContract } from './domain/user-step'
import type { ToolClass } from './core/engine-port'

const fullSha = { type: 'string', pattern: '^[0-9a-f]{40}$' }
// why: the step tools promise the same terms, so one text keeps the three descriptions from drifting apart.
const termsContract = ' The tool records its own delegated decision, checks first, then post, record, label (a required decision only), then relay: the mod writes its Question '
  + 'and Choice from the action, you give alternatives, reason and cost. A call refused by a check posts nothing; a post whose outcome is unknown stops before relaying; '
  + 'a failure after the post names which of post, record and label landed, and relays nothing. The unit\'s agent is shown that Choice verbatim with the step, '
  + `and its mod checks the step against the decision's record; a Choice over ${choiceRelayLimit} characters is refused before posting. `
  + 'The result says "decision posted, step relayed; the outcome comes in the done": the unit\'s mod records the decision applied, not applied (refused before any effect) or unknown.'

// why: these tools address a unit by its issue and touch no GitHub record, so their description is the only place a coordinator learns which issues they serve.
const scopeOnly = ' It acts only on an issue of this coordinator\'s delegation scope or a sub-issue of one at any depth, and refuses any other, naming why: '
  + 'this coordinator delegates nothing, the issue has no ancestor in the scope, or the scope or the issue\'s ancestors cannot be read.'

// why: the step tools take the same decision fields, so one schema keeps them from drifting apart.
const decisionFields = {
  alternatives: { type: 'string', minLength: 1, description: 'The alternatives considered, the decision\'s Alternatives considered.' },
  cost: { type: 'string', enum: costs, description: 'The cost of going back. A routine action declared at medium or high is required, so the user reviews it.' },
}

/** The rules the delegation layer adds to the description of each core tool it has one for. */
export const coreToolRules = {
  issue_create: 'A coordinator\'s create with a triage only the triage hand-over allows is refused: create the issue as needs-triage, post the decision on it with issue_comment, '
    + 'then set the triage with issue_edit.',
  issue_edit: 'A coordinator\'s delegated triage (a change only the triage hand-over allows) or edit of a delegated issue\'s body rests on a required delegated decision posted '
    + 'on the issue first with issue_comment, at cost medium or high: each such edit takes the oldest one no edit took yet and records it applied, not applied or unknown; '
    + 'with none, the edit is refused and nothing is written. A triage and a body edit are two calls, each on its own decision. '
    + 'Removing the delegated-review label is refused: only the mod removes it, once the issue holds no open delegated decision.',
  issue_close: 'The closing comment may not start with "## Delegated".',
  issue_comment: 'A coordinator\'s GitHub write channel. '
    + 'A body whose first line is "## Delegated decision" must carry ### Question, ### Alternatives considered, ### Choice, ### Reason, ### Cost of going back (low, medium or high), '
    + 'and is an answer: routine at cost low (the mod adds its ### Review section, no label), required at medium or high (the delegated-review label goes on the issue); '
    + 'a ### Review section and a "## Delegated decision closed" comment are the mod\'s and refused here. '
    + 'A change to an acceptance criterion is an issue_edit of the delegated issue\'s body, never only an answer; a user-visible design choice the body does not carry is declared at cost medium. '
    + 'A delegated triage or body edit rests on a required decision posted here first, which the issue_edit takes. '
    + 'Approvals, skips, follow-ups and retirements record their own decision through their tools: never post one for them here. '
    + 'The user reviews each decision with a body whose first line is "## Delegated review", carrying ### Decision (the decision comment\'s URL) and ### Outcome '
    + '(confirmed, follow-up #<issue>, fix #<issue>, superseded <later decision URL on the issue>, or not applied when this clone records it so); once no open decision '
    + '(required, neither reviewed nor closed) remains, the label comes off, and is put back if a re-read finds one. A review is refused from the coordinator, a delegated unit, or a session whose delegation scope cannot be read.',
  milestone: 'Not available to the coordinator.',
}

/**
 * Registers the delegation layer's tools, each with its class.
 * @param register - Registers one tool with its class.
 */
export async function registerDelegationSurface(register: (toolClass: ToolClass, spec: ToolSpec) => Promise<void>): Promise<void> {
  await register('write', {
    name: 'merge_child',
    isDeferred: false,
    description: 'Coordinator only, under delegation: merges finished child units\' branches (child with tip, or children: up to 3 { branch, tip } sharing one parent, stacked in order) into the parent branch they were cut from — '
      + 'tip is required: the full 40-hex SHA the review\'s GO named, never one taken from the unit\'s done line or a fresh git rev-parse of the branch; a branch no longer at its tip is refused with nothing changed unless its parent already holds it, and only the given commits are merged — '
      + 'a child whose tip does not descend from its unit\'s recorded base, or whose descent cannot be read, is refused — '
      + 'each child lands as its own merge commit onto the commit below it, never a fast-forward, refused on conflict — '
      + 'moving the parent only inside a call, by a compare-and-set from the tip the call read, to the top of the stack the call built, once a gate-stage Verify pass is recorded on that exact tree (a unit\'s own pass does not count). '
      + 'Without that pass the call queues the stack\'s gate and answers at once: the coordinator\'s tick enqueues it and the core\'s next tick starts it, within about two minutes, and runs it in the background through the Verify queue, '
      + 'and its outcome comes as a message in your own mailbox, naming the children to call merge_child with again (by branch@tip); that call finds the recorded pass and moves the parent. '
      + 'A red gate is bisected by prefix: the culprit is named with the failing command, its output tail and its log, for the coordinator to relay to that child\'s unit, and the outcome names the green prefix to merge; '
      + 'a prefix names a culprit only when it failed on the same command as the top, and one red on another command names none, giving both commands with their output tails. '
      + 'A gate command that exits 75 (its last lines say why) or hits the gate\'s deadline is not verified, at the top or at a prefix: no child is named, no evidence is written and nothing merges; '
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
  await register('write', {
    name: 'commit',
    isDeferred: false,
    description: 'Delegated unit only: commits unsigned on the unit\'s own branch checked out here, and records it as delegated; Bash git commit is refused in a delegated unit. '
      + 'With paths, it first stages exactly those files itself, so no git add is needed; it refuses, staging and committing nothing, a path whose real location is outside '
      + 'this worktree, a path with no change, or while another path is already staged. Without paths, it commits what is staged. Never pushes.',
    inputSchema: { type: 'object', properties: { message: { type: 'string', minLength: 1 },
      paths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, description: 'The changed files to stage and commit, relative to the worktree\'s top level or absolute.' } },
    required: ['message'], additionalProperties: false },
  })
  await register('write', {
    name: 'merge_parent',
    isDeferred: false,
    description: 'Delegated unit only, when the coordinator asks for it: merges the parent branch\'s current tip into the unit\'s own branch checked out clean here, '
      + 'unsigned and recorded as delegated, so merge_child then merges the child cleanly; on a conflict it names the paths and leaves the merge in progress: '
      + 'resolve, git add, then conclude it with the commit tool. Run Verify on the merged tree. Never rebases or pushes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await register('write', {
    name: 'spawn',
    isDeferred: false,
    description: 'Coordinator only: starts the unit session of an issue in its own worktree on branch <type>/<n>-<title slug> (<n>-<title slug> without a Conventional Commit prefix), ' +
      'from the default branch, or from the branch of its one open blocker once that blocker\'s unit is finished or integrated; a sub-issue of an issue with a unit branch starts from that branch\'s tip, ' +
      'its parent issue never waited on as a blocker, and held while that parent is delegated and has no unit branch yet. ' +
      'An issue with a holder (its nearest ancestor with a unit branch) starts from the holder\'s branch only once every open blocker that is not one of its ancestors is integrated there. Idempotent: a live session is reused, ' +
      'a worktree without one is reopened and its session resumed. Refused beyond the configured cap of concurrent units. ' +
      'instructions: the unit-specific rules, appended verbatim to the start prompt so its first turn starts with them, and kept for every successor a handoff starts, appended to its continuation prompt; a unit already prompted does not get them, and text sent later by unit_prompt is not kept. ' +
      'model and effort: your own judgement of what this unit needs, with a one-line reason; omitting both pins this coordinator\'s default model (recorded and passed as --model at every start) ' +
      'and passes no effort override, which is also the strong choice. ' +
      'Pick a cheaper model or a lower effort only for work that is fully specified and routine; anything with open design questions or security weight keeps the defaults. ' +
      'The choice is recorded, shown in plan, and kept on every resume; a unit that fails Verify twice in a row is escalated by the mod to this coordinator\'s model at the ' +
      'working-agreement-delegation.escalationEffort row\'s effort (high by default), which a unit with no effort override counts as below.',
    inputSchema: { type: 'object', properties: { number: issueNumber, instructions: { type: 'string' },
      model: { type: 'string', minLength: 1, description: 'A model name or alias the claude CLI accepts; checked before anything starts.' },
      effort: { type: 'string', enum: [...efforts] },
      reason: { type: 'string', minLength: 1, description: 'One line: why this unit gets that model or effort. Required with either.' } },
    required: ['number'], additionalProperties: false },
  })
  await register('write', {
    name: 'escalate_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: raises a unit below the escalation target to it, keeping its whole '
      + 'conversation. The target is this coordinator\'s model at the working-agreement-delegation.escalationEffort row\'s effort (high by default); a unit with no effort override counts as '
      + 'below it, so it is restarted once to record that effort. It is published in the delegation scope first, '
      + 'so the unit judges against it too. The mod closes its idle session and resumes it, records the new level, which every later start passes, and says so. A unit that works is escalated once it is idle, never mid-turn. '
      + 'Use it when the unit meets a need its level was not picked for, such as an unexpected design decision; routine decisions do not call for it.',
    inputSchema: { type: 'object', properties: { number: issueNumber, reason: { type: 'string', minLength: 1, description: 'Why the unit needs more capability.' } },
      required: ['number', 'reason'], additionalProperties: false },
  })
  await register('read', {
    name: 'plan',
    isDeferred: false,
    description: 'Coordinator only, read-only: for each delegated issue lists its native parent and whether that parent has a unit branch, its open blockers and their unit states (none, working, finished, integrated), '
      + 'its own unit state, its unit\'s model, effort, reason and the base it was cut from, and whether spawn would start it now and from which branch, by spawn\'s own rules, the cap included; issues that can start now come first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })
  await register('write', {
    name: 'unit_prompt',
    isDeferred: false,
    description: 'Coordinator only: sends a message to the unit session of an issue through its mailbox; the unit\'s own session reads it at its next prompt '
      + 'or turn end, and an idle unit starts a turn for it. kind: inform (the default) for information, assign for new work. A text starting with / is refused, '
      + 'since a message runs no command: ask for a skill in plain text; a user\'s /flow approve, skip or follow-up goes through approve_unit, skip_unit or follow_up_unit. '
      + 'expects: step:<id>, a step of the unit\'s flow, on an assign only; an assign delivered while the unit is at another step is never shown to it: '
      + `a stale assign comes back to you as an inform the mod writes.${scopeOnly}`,
    inputSchema: { type: 'object', properties: { number: issueNumber, text: { type: 'string', minLength: 1 }, kind: { type: 'string', enum: ['inform', 'assign'] },
      expects: { type: 'string', pattern: '^step:[\\w-]+$', description: 'The unit step the message is written for, such as step:code; refused on an inform.' } },
      required: ['number', 'text'], additionalProperties: false },
  })
  await register('write', {
    name: 'send',
    isDeferred: false,
    description: 'Sends a typed message through the mailboxes; never type into another session\'s terminal. A delegated unit opens a conversation with its coordinator '
      + 'with a question: a design gap, a ⛳ or a stop only the coordinator or the user can lift, with its options and your proposal. '
      + 'A unit reports anything else with an inform, which opens no conversation and takes no reply; it is refused while an assign is open, '
      + 'whose done carries the report instead, and never sent as a reply. '
      + 'A reply names the id of the message it answers in in_reply_to and goes back to that message\'s sender: answer to a question, done to an assign. '
      + 'Any other reply is refused, and a message is replied to once. Keep the body short; put long text in an issue comment and its URL in refs. '
      + 'A question lists its choices in options. There is no user mailbox: a coordinator asks the user a question only the user can decide in its own '
      + 'conversation, then answers the unit; the answer is information, never approval.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: [...sendKinds] }, body: { type: 'string', minLength: 1 },
      in_reply_to: { type: 'string', minLength: 1, description: 'The id of the message this answers; only for answer and done.' },
      refs: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'URLs or repository paths the body points to.' },
      options: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'A question\'s choices, labelled a, b, c….' } },
    required: ['kind', 'body'], additionalProperties: false },
  })
  await register('read', {
    name: 'unit_read',
    isDeferred: false,
    description: `Coordinator only: reads the recent terminal output of an issue's unit session.${scopeOnly}`,
    inputSchema: { type: 'object', properties: { number: issueNumber, lines: { type: 'integer', minimum: 1, maximum: 500 } }, required: ['number'], additionalProperties: false },
  })
  await register('write', {
    name: 'approve_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: the only way to approve a delegated unit\'s diagnosis; unit_prompt refuses a literal /flow approve. '
      + 'Takes a typed message: kind approve, the unit\'s diagnosis comment URL, its recorded red command, any amendments, and the decision fields. Refused unless the unit\'s '
      + 'Diagnose waits for approval and the red was recorded before the diagnosis. Its decision\'s Choice is "/flow approve <diagnosis> on red <command>", then the amendments '
      + 'verbatim: an approval at cost low, amendments included, is routine (marked in a ### Review section, no delegated-review label); a cost of medium or high '
      + 'makes it required. A change to an acceptance criterion is an issue_edit of the delegated issue\'s body, never only an amendment; a user-visible design choice the body '
      + `does not carry is declared at cost medium. The unit's mod checks it again before it approves and answers with a done naming the outcome.${termsContract} ${relayContract}`,
    inputSchema: { type: 'object', properties: { number: issueNumber, kind: { type: 'string', enum: ['approve'] },
      diagnosis: { type: 'string', minLength: 1, description: 'The unit\'s diagnosis comment URL.' },
      red: { type: 'string', minLength: 1, description: 'The unit\'s recorded red command, argv joined by spaces, or its argv as JSON when that text matches more than one red.' },
      amendments: { type: 'string', minLength: 1, description: 'Every change to the approved fix, shown to the unit verbatim after the Choice. Never put one anywhere else.' },
      ...decisionFields, reason: { type: 'string', minLength: 1, description: 'Why the diagnosis is approved, the decision\'s Reason.' } },
    required: ['number', 'kind', 'diagnosis', 'red', 'alternatives', 'reason', 'cost'], additionalProperties: false },
  })
  await register('write', {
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
  await register('write', {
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
  await register('write', {
    name: 'retire_unit',
    isDeferred: false,
    description: 'Coordinator only, under delegation: retires the unit of an issue in its scope so a later spawn starts it fresh. The mod deletes none of its work: it closes the '
      + 'unit\'s session, keeps the branch tip as refs/retired/<n>/<timestamp>, moves the checkout aside to <worktree>.retired-<timestamp>, deletes the branch only while '
      + 'unmoved, writes the archive record, removes its records and transcript, then posts the retirement as a delegated decision on the issue, routine at cost low and required at medium or high (Question, Alternatives '
      + 'and Choice written by the mod; a post that fails is owed, and the coordinator\'s tick retries it) and names the resume and '
      + 'reclaim commands. Refused, removing nothing, outside a unit host, for a session that may still run with no workspace to close, for a '
      + 'workspace whose path differs from the branch\'s worktree, for a branch with no worktree whose session\'s checkout or a detached checkout remains, for a branch with a '
      + 'PR or merged into another branch, the calling session\'s own unit, and issues outside the scope, whose retirement is the user\'s /flow retire. A step that fails '
      + 'after something changed returns an error marked stopped, naming the steps done, where the checkout and branch are, and how to finish. Once its session\'s close '
      + 'ran, neither end is a refusal: a session that does not end stops it, naming the close, and an end the unit host cannot read did not finish, naming what to check; '
      + 'both leave the checkout, branch and records untouched. A retirement never marks an issue delivered: before retiring the unit of an issue resolved '
      + 'without code, add delivered to it yourself with issue_edit.',
    inputSchema: { type: 'object', properties: { number: issueNumber, reason: { type: 'string', minLength: 1, description: 'Why the unit is redone: the decision\'s reason.' },
      cost: decisionFields.cost }, required: ['number', 'reason', 'cost'], additionalProperties: false },
  })
}
