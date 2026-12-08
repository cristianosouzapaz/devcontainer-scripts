import { stop, unknown } from '../domain/outcome'
import { judgeUnlanded, readBackFailedWrite } from '../lib/gh-call'
import { runGh } from '../lib/github'
import { isNonEmptyString, isRecord } from '../lib/guards'
import { parseJson, toStringOrEmpty } from '../lib/json'
import type { ProcessPort } from '../lib/process'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'

/** A milestone tool call: create one with an optional description and due date, or close one, by title. */
export type MilestoneInput = { action: 'create'; title: string; description?: string; dueOn?: string } | { action: 'close'; title: string }

/** A milestone as the read-back lists it, its due date reduced to the day. */
interface Milestone { number: number; title: string; state: string; description: string; dueOn: string }

/** A failed gh write, with gh's mark when its request may still have landed. */
interface FailedWrite { error: string; isOutcomeUnknown?: true }

const milestonesPath = 'repos/{owner}/{repo}/milestones'

/**
 * Reads the milestone tool's fields, refusing a value of the wrong shape.
 * @param args - The call's arguments.
 * @returns The fields, or the first malformed one.
 */
export function readMilestoneInput(args: Record<string, unknown>): Result<MilestoneInput> {
  const { action, title, description, dueOn } = args
  if (!isNonEmptyString(title)) return fail('title must be a non-empty string.')
  if (action === 'close') {
    return description === undefined && dueOn === undefined ? succeed({ action, title }) : fail('close takes only the title: description and dueOn are for create.')
  }
  if (action !== 'create') return fail('action must be create or close.')
  if (description !== undefined && !isNonEmptyString(description)) return fail('description must be a non-empty string.')
  // why: a date that does not survive a round trip, such as 2026-02-30, would be stored as another day.
  if (dueOn !== undefined && (typeof dueOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueOn) || Number.isNaN(Date.parse(dueOn)) || new Date(dueOn).toISOString().slice(0, 10) !== dueOn)) {
    return fail('dueOn must be a date written YYYY-MM-DD.')
  }
  return succeed({ action, title, ...(description === undefined ? {} : { description }), ...(dueOn === undefined ? {} : { dueOn }) })
}

/**
 * Lists every milestone of the repository, open or closed.
 * @param processes - The engine's process runner.
 * @returns The milestones, or the read failure.
 */
async function readMilestones(processes: ProcessPort): Promise<Result<Milestone[]>> {
  const listed = await runGh(processes, ['api', `${milestonesPath}?state=all&per_page=100`, '--paginate', '--jq',
    '.[] | {number, title, state, description, due_on}'], 'read')
  if (!listed.isOk) return fail(`cannot read the milestones: ${listed.error}`)
  const rows = listed.value.split('\n').filter(Boolean).map(line => parseJson(line)).flatMap(row => row.isOk && isRecord(row.value) ? [row.value] : [])
  return succeed(rows.map(row => ({ number: Number(row.number), title: toStringOrEmpty(row.title), state: toStringOrEmpty(row.state),
    description: toStringOrEmpty(row.description), dueOn: toStringOrEmpty(row.due_on).slice(0, 10) })))
}

/**
 * Finds a milestone by its exact title.
 * @param processes - The engine's process runner.
 * @param title - The title.
 * @returns The milestone, null when none has that title, or the read failure.
 */
async function findMilestone(processes: ProcessPort, title: string): Promise<Result<Milestone | null>> {
  const milestones = await readMilestones(processes)
  return milestones.isOk ? succeed(milestones.value.find(milestone => milestone.title === title) ?? null) : milestones
}

/**
 * Names the fields a created milestone does not carry as asked.
 * @param milestone - The milestone as read back.
 * @param input - What the call asked for.
 * @returns The mismatches, empty when it matches.
 */
function listMismatches(milestone: Milestone, input: Extract<MilestoneInput, { action: 'create' }>): string[] {
  return [
    ...milestone.description === (input.description ?? '') ? [] : [`description is "${milestone.description}"`],
    ...milestone.dueOn === (input.dueOn ?? '') ? [] : [`due date is ${milestone.dueOn || 'unset'}, not ${input.dueOn ?? 'unset'}`],
    ...milestone.state === 'open' ? [] : [`state is ${milestone.state}`],
  ]
}

/**
 * Judges a failed milestone write by reading it back after a settle wait: a milestone that shows the write landed, which the caller words as a
 * stop; a refusal only when gh's failure rules out a late landing and the read-back shows it did not land, a create finding no milestone or a
 * close finding the milestone still open; otherwise an unfinished call.
 * @param processes - The engine's process runner.
 * @param title - The milestone's title.
 * @param sent - gh's failure.
 * @param verb - What the write does to the milestone.
 * @param isLanded - Tells from the milestone read back whether the write landed.
 * @returns The milestone the write landed on, or the refusal or unfinished call.
 */
async function judgeFailedWrite(processes: ProcessPort, title: string, sent: FailedWrite, verb: 'created' | 'closed', isLanded: (milestone: Milestone) => boolean): Promise<Result<Milestone>> {
  const check = `the repository's milestones on GitHub before ${verb === 'created' ? 'creating' : 'closing'} it again`
  const read = await readBackFailedWrite(processes, reader => findMilestone(reader, title))
  if (!read.isOk) return unknown(`gh api may have ${verb} milestone ${title}: ${sent.error}; ${read.error}`, check)
  if (read.value && isLanded(read.value)) return succeed(read.value)
  // why: a request that went out may still land after the read-back looked, and a closed milestone that is gone cannot tell what the close did.
  if (judgeUnlanded(sent) === 'unknown' || (verb === 'closed' && !read.value)) {
    return unknown(`gh api may have ${verb} milestone ${title}: ${sent.error}; ${read.value ? `it still reads ${read.value.state}` : 'it does not read back'}`, check)
  }
  return fail(`gh api failed: ${sent.error}; milestone ${title} ${verb === 'created' ? 'was not created' : 'is still open'}`)
}

/**
 * Creates a milestone, refusing a title already taken, then reads it back.
 * @param processes - The engine's process runner.
 * @param input - The title, description and due date.
 * @returns What was created, or the refusal, stop or unfinished call.
 */
async function createMilestone(processes: ProcessPort, input: Extract<MilestoneInput, { action: 'create' }>): Promise<Result<string>> {
  const existing = await findMilestone(processes, input.title)
  if (!existing.isOk) return existing
  if (existing.value) return fail(`A milestone titled ${input.title} already exists (${existing.value.state}).`)
  // why: GitHub stores a due date as a timestamp; noon UTC keeps the day the same in every time zone GitHub shifts it to.
  const created = await runGh(processes, ['api', milestonesPath, '-X', 'POST', '-f', `title=${input.title}`,
    ...(input.description ? ['-f', `description=${input.description}`] : []), ...(input.dueOn ? ['-f', `due_on=${input.dueOn}T12:00:00Z`] : [])], 'once')
  const failed = created.isOk ? '' : `; gh api failed: ${created.error}`
  const read = created.isOk ? await findMilestone(processes, input.title) : await judgeFailedWrite(processes, input.title, created, 'created', () => true)
  if (!read.isOk) return created.isOk ? stop(`Created milestone ${input.title}, but ${read.error}`) : read
  if (!read.value) return stop(`gh api reported milestone ${input.title} created, but it does not read back`)
  const mismatches = listMismatches(read.value, input)
  if (mismatches.length) return stop(`Created milestone ${input.title} (#${read.value.number}), but ${mismatches.join('; ')}${failed}`)
  const details = [...input.description ? ['with its description'] : [], ...input.dueOn ? [`due ${input.dueOn}`] : []]
  const text = `Created milestone ${input.title} (#${read.value.number})${details.length ? `, ${details.join(', ')}` : ''}`
  return created.isOk ? succeed(text) : stop(`${text}${failed}`)
}

/**
 * Closes a milestone with no open issue, then reads it back; one that still has open issues is refused and they are listed.
 * @param processes - The engine's process runner.
 * @param title - The milestone's title.
 * @returns The confirmation, or the refusal, stop or unfinished call.
 */
async function closeMilestone(processes: ProcessPort, title: string): Promise<Result<string>> {
  const found = await findMilestone(processes, title)
  if (!found.isOk) return found
  if (!found.value) return fail(`No milestone is titled ${title}.`)
  const { number } = found.value
  if (found.value.state === 'closed') return succeed(`Milestone ${title} (#${number}) is already closed`)
  const open = await runGh(processes, ['api', `repos/{owner}/{repo}/issues?milestone=${number}&state=open&per_page=100`, '--paginate', '--jq',
    '.[] | select(.pull_request == null) | .number'], 'read')
  if (!open.isOk) return fail(`cannot read the open issues of milestone ${title}: ${open.error}`)
  const issues = open.value.split('\n').filter(Boolean).map(line => `#${line.trim()}`)
  if (issues.length) return fail(`Milestone ${title} still has open issues: ${issues.join(', ')}. Close them or move them to another milestone first.`)
  const closed = await runGh(processes, ['api', `${milestonesPath}/${number}`, '-X', 'PATCH', '-f', 'state=closed'])
  if (!closed.isOk) {
    const landed = await judgeFailedWrite(processes, title, closed, 'closed', milestone => milestone.state === 'closed')
    return landed.isOk ? stop(`Closed milestone ${title} (#${number}); gh api failed: ${closed.error}`) : landed
  }
  const read = await findMilestone(processes, title)
  if (!read.isOk) return stop(`Closed milestone ${title}, but ${read.error}`)
  if (read.value?.state !== 'closed') return stop(`Closed milestone ${title}, but it reads back ${read.value?.state ?? 'missing'}`)
  return succeed(`Closed milestone ${title} (#${number})`)
}

/**
 * Creates or closes a milestone of this repository and reads it back.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns What was written, or the refusal, stop or unfinished call.
 */
export function writeMilestone(port: EnginePort, input: MilestoneInput): Promise<Result<string>> {
  return input.action === 'create' ? createMilestone(port.processes, input) : closeMilestone(port.processes, input.title)
}
