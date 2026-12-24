import type { ApiMessage } from 'claude-code'

import { deny } from '../domain/verdicts'
import { ponytailUserRoute } from '../domain/messages'
import type { Verdict } from '../domain/verdicts'
import type { EnginePort } from './engine-port'

/** Where a loop's context stands against the skill's opening. */
type ContextState = 'started' | 'not-started' | 'call-not-in-context'

/** The skill a code write needs in its loop's context. */
export const ponytailSkill = 'ponytail'
/** The task that installs the user's global skills, ponytail among them. */
const syncTask = 'Framework: Sync Global Agent Assets'
/** What every refusal a start cures tells the agent: a start in the write's own message came after the model wrote the call. */
const retry = 'then retry the write in a new message (a start in the same message as the write does not count)'

/**
 * Takes a skill file's opening: the body after its frontmatter, from its first line through its first prose paragraph, whitespace-normalized.
 * @param skill - The SKILL.md text.
 * @returns The opening, or undefined when the body holds no prose paragraph.
 */
function readOpening(skill: string): string | undefined {
  const paragraphs = skill.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim().split(/\r?\n\s*\r?\n/)
  const prose = paragraphs.findIndex(paragraph => !paragraph.trimStart().startsWith('#'))
  return prose < 0 ? undefined : normalize(paragraphs.slice(0, prose + 1).join(' '))
}

/**
 * Collapses every run of whitespace to one space.
 * @param text - The text.
 * @returns The normalized text.
 */
const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * Judges a loop's context before a write: only messages ahead of the assistant message carrying the write's own tool use count.
 * @param messages - The loop's context, oldest first.
 * @param toolUseId - The write's tool use id.
 * @param opening - The installed skill's opening.
 * @returns Whether the opening is in the context ahead of the write, or that the write's own message is not in it.
 */
function judgeContext(messages: readonly ApiMessage[], toolUseId: string, opening: string): ContextState {
  const own = messages.findIndex(message => message.role === 'assistant' && message.content.some(block => block.type === 'tool_use' && block.id === toolUseId))
  if (own < 0) return 'call-not-in-context'
  // why: a start's text arrives as user text, a Skill call's result holding only "Launching skill" (probe, issuecomment-7614445563); a tool's result starts nothing, so reading SKILL.md does not; the scan runs back from the write, the newest start being the likeliest.
  const isStarted = messages.slice(0, own).reverse().some(message => message.role === 'user'
    && message.content.some(block => block.type === 'text' && typeof block.text === 'string' && normalize(block.text).includes(opening)))
  return isStarted ? 'started' : 'not-started'
}

/**
 * Refuses a code write whose loop does not hold the installed ponytail skill's opening in its current context.
 * @param port - The engine calls.
 * @param event - The write: its tool use id and, in a subagent, its agent id.
 * @returns Allow, or the refusal naming what to do next.
 * @throws When the context or the delegation read throws, which the guard's catch turns into a refusal.
 */
export async function judgePonytail(port: EnginePort, event: { tool_use_id: string; agentId?: string }): Promise<Verdict> {
  const directory = await port.readClaudeDir()
  if (!directory) {
    return deny(`neither HOME nor CLAUDE_CONFIG_DIR is set, so ${ponytailSkill}'s SKILL.md cannot be found, and a code write needs it`,
      `set CLAUDE_CONFIG_DIR or HOME in Claude Code's environment, then start ${ponytailSkill} and retry the write`)
  }
  const path = `${directory}/skills/${ponytailSkill}/SKILL.md`
  // read site: ponytail-gate.judgePonytail
  const skill = await port.files.read(path).then(text => ({ text }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
  const opening = 'text' in skill ? readOpening(skill.text) : undefined
  if (opening === undefined) {
    const problem = 'error' in skill ? `cannot be read at ${path} (${skill.error})` : `at ${path} holds no opening`
    return deny(`${ponytailSkill} ${problem}, and a code write needs it`, `run the "${syncTask}" task, then start ${ponytailSkill} and retry the write`)
  }
  const messages = await port.readLoopMessages(event.agentId)
  if (!Array.isArray(messages)) {
    return deny(`this agent's conversation cannot be read (${(messages as { deny: string }).deny}), so whether ${ponytailSkill} is active cannot be checked`, 'leave the write to the main loop')
  }
  const state = judgeContext(messages, event.tool_use_id, opening)
  if (state === 'started') return { decision: 'allow' }
  if (state === 'call-not-in-context') {
    return deny("this write's tool use is not in its loop's context, so it did not come from the model's own message, and starting ponytail does not cure it",
      'make the write yourself with Edit, Write or NotebookEdit in a message of your own')
  }
  if (event.agentId !== undefined) {
    // why: one wording serves a subagent and a fork, which the mod cannot tell apart; it leads with the cure that works in both.
    return deny(`call the Skill tool for \`${ponytailSkill}\`, ${retry}`,
      `a subagent or a fork holds ${ponytailSkill} only once it starts it in its own context; otherwise\n(in a named subagent's definition) give the agent ${ponytailSkill} in its skills: (or Skill in its tools:)\nor leave the write to the main loop`)
  }
  return deny(`a code write needs the ${ponytailSkill} skill active in this loop's context, and it is not (never started, left the context in a compaction or a rewind, or its text changed since: start it again)`,
    `start ${ponytailSkill} with the Skill tool${ponytailUserRoute}, ${retry}`)
}
