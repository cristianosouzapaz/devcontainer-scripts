import type { CommandRunResult } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { runFlowCommand, startSkill } from './helpers'
import type { World } from './world'

/** Where a `/flow` subcommand runs against its turn: inside it, or at its refusal boundary, as the turn ends. */
export type RacePoint = 'mid-turn' | 'turn-end'

/** The skill whose start is the concurrent write: its record lands in the session record under the record lock. */
const racedSkill = 'grilling'

/**
 * Runs a `/flow` subcommand beside a concurrent Skill tool write under the record lock, both inside one main-loop turn ordered by its
 * engine events, then checks that the session record still parses and holds the tool write's fact: neither write lost or tore the
 * other. A subcommand that changes the session's own state runs at its refusal boundary, started as the turn ends.
 * @param $ - The test's engine.
 * @param world - The test world.
 * @param args - The subcommand's arguments.
 * @param point - Where it runs against the turn.
 * @returns What the subcommand answered.
 */
export async function raceFlowWrite($: Engine, world: World, args: string, point: RacePoint): Promise<CommandRunResult> {
  await $.turn.start({ text: 'mail 1 waiting', turnId: 'race' })
  const endTurn = async (): Promise<void> => { await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'race' }) }
  const [, result] = await Promise.all([startSkill($, racedSkill),
    point === 'turn-end' ? endTurn().then(() => runFlowCommand($, args)) : runFlowCommand($, args)])
  if (point === 'mid-turn') await endTurn()
  await world.clock.settle()
  const record = world.sessions.get(world.chat.id)
  expect(record, 'the session record parses').toBeDefined()
  expect([...record?.skills ?? [], ...record?.units.flatMap(unit => unit.skills) ?? []], 'the concurrent write is kept').toContain(racedSkill)
  return result
}
