import { findFlow, resolveUnitFlow } from '../domain/flow-definitions'
import type { EnginePort } from './engine-port'
import { readUnitSession } from './spawn-record'

/** The one form `expects` takes: the unit step the message was written for. */
const stepForm = /^step:([\w-]+)$/

/**
 * Judges a coordinator's `expects` before anything is sent: only `step:<id>`, on an assign, naming a step of the unit's declared flow.
 * An inform never carries one, since it asks for nothing.
 * @param port - The engine calls.
 * @param issue - The unit's issue.
 * @param kind - The message's kind.
 * @param expects - The argument as given.
 * @returns Why it is refused, or null when it may be sent.
 */
export async function judgeExpects(port: EnginePort, issue: number, kind: string, expects: unknown): Promise<string | null> {
  if (expects === undefined) return null
  if (kind === 'inform') {
    return 'an inform asks for nothing and is never dead-lettered, so it carries no expects: send work that must be done as an assign '
      + '(with expects if it only holds at that step), or the information as an inform without expects'
  }
  const id = typeof expects === 'string' ? stepForm.exec(expects)?.[1] : undefined
  if (!id) return 'expects must be step:<id>, a step of the unit\'s declared flow'
  const resolved = await readUnitSession(port, issue, { live: true })
  if (!resolved.isOk) return `${resolved.error}, so no step can be expected`
  const declaration = (await port.readFlow({ form: 'unit', identity: resolved.value.unit, session: resolved.value, fields: ['unit.declaration'] }))['unit.declaration']
  if (declaration?.kind === 'unreadable') return `#${issue}'s declaration cannot be read (${declaration.why}), so no step can be expected`
  const flow = findFlow(declaration?.kind === 'found' ? declaration.value.flow : null)
  if (!flow) return `#${issue}'s unit has no declared flow this session can read, so no step can be expected`
  // why: a child unit ends with Integrate in place of PR, and both are steps the unit may be expected at.
  const steps = new Set([...flow.steps, ...resolveUnitFlow(flow, true).steps].map(step => step.id))
  return steps.has(id) ? null : `${id} is not a step of #${issue}'s flow, whose steps are ${[...steps].join(', ')}`
}

/**
 * Tells whether a message's `expects` still holds for this session: empty always holds, `step:<id>` only while this session's current step is that one.
 * A step that cannot be read does not hold, so a message is never delivered on a guess.
 * @param port - The engine calls.
 * @param expects - The envelope's field.
 * @returns Null when it holds, else the stale reason naming the step it was written for and the step the unit was at.
 */
export async function readStaleness(port: EnginePort, expects: string): Promise<string | null> {
  if (!expects) return null
  const id = stepForm.exec(expects)?.[1]
  const position = id ? await port.readFlow({ form: 'session', fields: ['unit.position'] }).then(answer => answer['unit.position'], () => null) : null
  const at = position?.kind === 'found' ? position.value.current?.step.id : undefined
  if (id && at === id) return null
  return `stale: written for ${expects}, the unit was at ${at ? `step:${at}` : 'a step that could not be read'}`
}
