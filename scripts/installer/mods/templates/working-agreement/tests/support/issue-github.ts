import type { Options } from './world'
import { answerHierarchy } from './hierarchy'

/** An issue as the fake GitHub keeps it. */
interface FakeIssue {
  labels: string[]; assignees: string[]; parent: number | null; blockedBy: number[]; state: string; stateReason: string | null; milestone?: string; issueType?: string
}

/** A repository label's style, as `gh label create --force` sets it and the labels endpoint reads it back. */
interface FakeLabel { color: string; description: string }

/** A milestone as the fake GitHub keeps it. */
interface FakeMilestone { number: number; title: string; state: string; description: string; dueOn: string | null }

/** A posted issue comment, with its author's login and creation time. */
interface FakeComment { issue: number; url: string; body: string; author?: string; createdAt?: string }

/** What the fake GitHub starts with, and the faults it injects. */
interface IssueGithubOptions {
  labels?: string[]
  issueTypes?: string[] | null
  issues?: Record<number, Partial<FakeIssue>>
  isParentDropped?: boolean
  isLabelReadFailing?: boolean
  milestones?: Omit<FakeMilestone, 'number'>[]
  openIssuesByMilestone?: Record<number, number[]>
}

/** The fake GitHub, its state and its call log. */
export interface IssueGithub {
  calls: string[][]; issues: Map<number, FakeIssue>; milestones: FakeMilestone[]; comments: FakeComment[]; labelStyles: Map<string, FakeLabel>; faults: IssueGithubFaults
  gh: NonNullable<Options['gh']>
}

/** The faults a test switches on after the fake is built. */
interface IssueGithubFaults { isCommentReadFailing: boolean; isEditIgnored: boolean }

/** The triage labels every repository carries. */
export const triageLabels = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']

const defaultTypes = ['build', 'chore', 'ci', 'config', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style']

/** The labels a repository with no `issues` config holds once `/flow setup-labels` ran under both plugins: those the issue tools require, and the layer's `delegated-review`. */
export const defaultIssueLabels = [...triageLabels, 'delegated-review', ...defaultTypes.map(type => `type::${type}`), 'priority::high', 'priority::medium', 'priority::low']

/** A complete ticket under the default issues config. */
export const ticket = {
  title: 'feat(mod): issue tools', kind: 'ticket', triage: 'ready-for-agent', type: 'feat', priority: 'medium', parent: 419, blockedBy: [445],
  sections: { 'Parent': '#419', 'What to build': 'The tools.', 'Acceptance criteria': '- [ ] works', 'Blocked by': '#445' },
}

/**
 * Collects every value of a repeatable flag.
 * @param args - The gh arguments.
 * @param flag - The flag.
 * @returns Its values in order.
 */
export const values = (args: string[], flag: string): string[] => args.flatMap((arg, index) => arg === flag ? [args[index + 1] ?? ''] : [])

/**
 * Builds a GitHub that keeps issues, labels and comments in memory and records every gh call.
 * @param options - Its labels, issues, native types and faults.
 * @returns The fake.
 */
export function createIssueGithub(options: IssueGithubOptions = {}): IssueGithub {
  const calls: string[][] = []
  const comments: FakeComment[] = []
  const faults: IssueGithubFaults = { isCommentReadFailing: false, isEditIgnored: false }
  const seeded = Object.entries(options.issues ?? { 7: { labels: ['needs-triage'] } })
  const issues = new Map<number, FakeIssue>(seeded.map(([number, issue]) =>
    [Number(number), { labels: [], assignees: ['me'], parent: null, blockedBy: [], state: 'OPEN', stateReason: null, ...issue }]))
  const milestones: FakeMilestone[] = (options.milestones ?? []).map((milestone, index) => ({ number: index + 1, ...milestone }))
  // why: the ticket's parent exists on GitHub but is no issue a test edits, so it reads back without joining the issues it counts.
  const ticketParent: FakeIssue = { labels: [], assignees: ['me'], parent: null, blockedBy: [], state: 'OPEN', stateReason: null }
  const login = (name: string): string => name === '@me' ? 'me' : name
  const labelStyles = new Map<string, FakeLabel>()
  // why: bodies are kept apart from the issues, so a test comparing an issue's fields sees only the fields the mod confirms.
  const bodies = new Map<number, string>()
  const gh: IssueGithub['gh'] = args => {
    calls.push(args)
    const milestoneCall = answerMilestones(args, milestones, options.openIssuesByMilestone ?? {})
    if (milestoneCall) return milestoneCall
    if (args.join(' ') === 'api repos/{owner}/{repo}/labels --paginate --jq .[].name') {
      return options.isLabelReadFailing ? { exitCode: 1, stderr: 'HTTP 502' } : { stdout: (options.labels ?? defaultIssueLabels).join('\n') }
    }
    const listed = /^api repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/comments --paginate/.exec(args.join(' '))
    if (listed) {
      if (faults.isCommentReadFailing) return { exitCode: 1, stderr: 'HTTP 504: Gateway Timeout' }
      return { stdout: comments.filter(comment => comment.issue === Number(listed[1]))
        .map(({ url, body, author = 'me', createdAt = new Date(0).toISOString() }) => JSON.stringify({ url, body, createdAt, author })).join('\n') }
    }
    if (/^api repos\/\{owner\}\/\{repo\}\/issues\?state=all&sort=created&direction=desc/.test(args.join(' '))) {
      // why: the mod asks for one page of 30, newest first, as GitHub answers it.
      return { stdout: [...issues.keys()].reverse().slice(0, 30).map(number => JSON.stringify({ url: `https://github.com/o/r/issues/${number}`, body: bodies.get(number) ?? '' })).join('\n') }
    }
    const bodyRead = /^api repos\/\{owner\}\/\{repo\}\/issues\/(\d+) --jq \.body$/.exec(args.join(' '))
    if (bodyRead) return issues.has(Number(bodyRead[1])) ? { stdout: `${bodies.get(Number(bodyRead[1])) ?? ''}\n` } : { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }
    const labelRead = /^api --include repos\/\{owner\}\/\{repo\}\/labels\/(.+)$/.exec(args.join(' '))
    if (labelRead) {
      const name = decodeURIComponent(labelRead[1] ?? '')
      const style = [...labelStyles].find(([each]) => each.toLowerCase() === name.toLowerCase())
      return style ? { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ name: style[0], ...style[1] })}` }
        : { exitCode: 1, stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}', stderr: 'gh: Not Found (HTTP 404)' }
    }
    const query = args.at(-1) ?? ''
    // why: this fake keeps native parents only; the sub-issue and blocker listings are the world's to answer.
    const parents = !query.includes('{number parent{') ? undefined : answerHierarchy(Object.fromEntries([...issues].map(([number, issue]) => [number, { state: issue.state === 'CLOSED' ? 'CLOSED' as const : 'OPEN' as const,
      stateReason: issue.stateReason, labels: issue.labels, parent: issue.parent, blockedBy: issue.blockedBy, body: bodies.get(number) ?? '' }])))(args)
    if (parents) return parents
    if (args[1] === 'graphql' && query.includes('issueTypes')) {
      const types = options.issueTypes ?? null
      return { stdout: JSON.stringify({ data: { repository: { issueTypes: types && { nodes: types.map(name => ({ name })) } } } }) }
    }
    const snapshot = /issue\(number:(\d+)\)\{state title (?:url )?labels/.exec(query)
    const viewed = snapshot && issues.get(Number(snapshot[1]))
    if (viewed) {
      return { stdout: JSON.stringify({ data: { repository: { issue: { state: viewed.state, title: 'feat: x', labels: { pageInfo: { hasNextPage: false }, nodes: viewed.labels.map(name => ({ name })) },
        parent: viewed.parent ? { number: viewed.parent } : null } } } }) }
    }
    const read = /issue\(number:(\d+)\)\{state stateReason/.exec(query)
    if (read) {
      const issue = issues.get(Number(read[1])) ?? (Number(read[1]) === ticket.parent ? ticketParent : undefined)
      if (!issue) return { exitCode: 1, stderr: 'not found' }
      return { stdout: JSON.stringify({ data: { repository: { issue: { state: issue.state, stateReason: issue.stateReason,
        labels: { nodes: issue.labels.map(name => ({ name })) }, assignees: { nodes: issue.assignees.map(name => ({ login: name })) },
        parent: issue.parent === null ? null : { number: issue.parent }, blockedBy: { nodes: issue.blockedBy.map(number => ({ number })) },
        milestone: issue.milestone === undefined ? null : { title: issue.milestone, state: (milestones.find(each => each.title === issue.milestone)?.state ?? 'open').toUpperCase() },
        issueType: issue.issueType === undefined ? null : { name: issue.issueType } } } } }) }
    }
    if (args[0] === 'issue' && args[1] === 'create') {
      const number = 100 + issues.size
      const parent = values(args, '--parent')[0]
      const [milestone] = values(args, '--milestone')
      const [issueType] = values(args, '--type')
      bodies.set(number, values(args, '--body')[0] ?? '')
      issues.set(number, { labels: values(args, '--label'), assignees: values(args, '--assignee').map(login), state: 'OPEN', stateReason: null,
        parent: parent && !options.isParentDropped ? Number(parent) : null, blockedBy: values(args, '--blocked-by').map(Number),
        ...(milestone === undefined ? {} : { milestone }), ...(issueType === undefined ? {} : { issueType }) })
      return { stdout: `https://github.com/o/r/issues/${number}\n` }
    }
    const number = Number(args[2])
    const issue = issues.get(number)
    if (args[0] === 'issue' && issue && args[1] === 'edit') {
      if (args.length === 3) return { exitCode: 1, stderr: 'field to edit flag required when not running interactively' }
      const unknown = values(args, '--add-label').find(label => !(options.labels ?? defaultIssueLabels).includes(label))
      if (unknown) return { exitCode: 1, stderr: `'${unknown}' not found` }
      if (faults.isEditIgnored) return { stdout: `https://github.com/o/r/issues/${number}\n` }
      const removed = values(args, '--remove-label')
      issue.labels = [...new Set([...issue.labels.filter(label => !removed.includes(label)), ...values(args, '--add-label')])]
      const unassigned = values(args, '--remove-assignee').map(name => login(name).toLowerCase())
      issue.assignees = [...issue.assignees.filter(name => !unassigned.includes(name.toLowerCase())), ...values(args, '--add-assignee').map(login)]
      const unblocked = values(args, '--remove-blocked-by').map(Number)
      // why: GitHub refuses a blocked-by link that already exists, after gh has applied the edit's other changes.
      const taken = values(args, '--add-blocked-by').map(Number).some(blocker => issue.blockedBy.includes(blocker))
      issue.blockedBy = [...new Set([...issue.blockedBy.filter(blocker => !unblocked.includes(blocker)), ...values(args, '--add-blocked-by').map(Number)])]
      const [parent] = values(args, '--parent')
      if (parent !== undefined) issue.parent = Number(parent)
      if (args.includes('--remove-parent')) issue.parent = null
      const [milestone] = values(args, '--milestone')
      if (milestone !== undefined) issue.milestone = milestone
      if (args.includes('--remove-milestone')) delete issue.milestone
      const [issueType] = values(args, '--type')
      if (issueType !== undefined) issue.issueType = issueType
      if (taken) return { exitCode: 1, stderr: 'GraphQL: Target issue has already been taken (addBlockedBy)\n' }
      return { stdout: `https://github.com/o/r/issues/${number}\n` }
    }
    if (args[0] === 'issue' && issue && args[1] === 'close') {
      // why: gh's closeRun returns before any request on an issue already closed, posting no comment and keeping its reason.
      if (issue.state === 'CLOSED') return { stdout: '' }
      Object.assign(issue, { state: 'CLOSED', stateReason: (values(args, '--reason')[0] ?? '').toUpperCase().replace(' ', '_') })
      return { stdout: '' }
    }
    if (args[0] === 'issue' && issue && args[1] === 'reopen') {
      Object.assign(issue, { state: 'OPEN', stateReason: null })
      return { stdout: '' }
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      const url = `https://github.com/o/r/issues/${number}#issuecomment-${comments.length + 1}`
      // why: each post is created after the last, so a check on creation order sees them in posting order.
      comments.push({ issue: number, url, body: values(args, '--body')[0] ?? '', createdAt: new Date(1000 + comments.length).toISOString() })
      return { stdout: `${url}\n` }
    }
    if (args[0] === 'label' && args[1] === 'create') {
      const name = args[2] ?? ''
      const before = labelStyles.get(name)
      labelStyles.set(name, { color: values(args, '--color')[0] ?? before?.color ?? 'ededed', description: values(args, '--description')[0] ?? before?.description ?? '' })
      return { stdout: '' }
    }
    return undefined
  }
  return { calls, issues, milestones, comments, labelStyles, faults, gh }
}

/**
 * Answers the mod's milestone REST calls as GitHub would: list, create, close, and the open issues of one.
 * @param args - The gh arguments.
 * @param milestones - The fake's milestones, which create and close change.
 * @param openIssues - Each milestone number's open issues.
 * @returns The world's gh answer, or undefined for any other call.
 */
function answerMilestones(args: string[], milestones: FakeMilestone[], openIssues: Record<number, number[]>): ReturnType<NonNullable<Options['gh']>> {
  if (args[0] !== 'api') return undefined
  const path = args[1] ?? ''
  const field = (name: string): string | undefined => values(args, '-f').find(value => value.startsWith(`${name}=`))?.slice(name.length + 1)
  if (path.startsWith('repos/{owner}/{repo}/milestones?')) {
    return { stdout: milestones.map(({ number, title, state, description, dueOn }) => JSON.stringify({ number, title, state, description, due_on: dueOn })).join('\n') }
  }
  if (path === 'repos/{owner}/{repo}/milestones' && args.includes('POST')) {
    const dueOn = field('due_on')
    milestones.push({ number: milestones.length + 1, title: field('title') ?? '', state: 'open', description: field('description') ?? '',
      dueOn: dueOn === undefined ? null : `${dueOn.slice(0, 10)}T07:00:00Z` })
    return { stdout: '{}' }
  }
  const closing = /^repos\/\{owner\}\/\{repo\}\/milestones\/(\d+)$/.exec(path)
  if (closing && args.includes('PATCH')) {
    const milestone = milestones.find(each => each.number === Number(closing[1]))
    if (milestone) milestone.state = field('state') ?? milestone.state
    return milestone ? { stdout: '{}' } : { exitCode: 1, stderr: 'HTTP 404: Not Found' }
  }
  const listed = /^repos\/\{owner\}\/\{repo\}\/issues\?milestone=(\d+)&state=open/.exec(path)
  return listed ? { stdout: (openIssues[Number(listed[1])] ?? []).join('\n') } : undefined
}
