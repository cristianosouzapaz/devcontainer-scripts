import type { Engine, Plugin } from 'claude-code/testing'
import type { WorkingAgreement } from '../../types'

/** The ops of the core's noun, by name. */
type Op = keyof WorkingAgreement

/** How the mark starts that stands for a value that is no plain data: one JSON would write as something else. */
export const notPlainMark = '<not plain: '
/** How this caller's commands are entered. */
const entry = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 80 } }

// why: the engine runs the core's own hooks only for a call from another plugin, so a caller plugin asks each op as the delegation layer does; it runs in its own environment, which gets this function's text alone, so its answer crosses encoded and the encoder and its marks are written inside.
export const nounCaller: Plugin = { name: 'noun-caller', register: on => {
  const encode = (answer: unknown): string => JSON.stringify(answer, function (this: Record<string, unknown>, key: string): unknown {
    // why: JSON hands a replacer a Date already as text, so the holder's own value is judged.
    const value = this[key]
    if (value === undefined) return '<undefined>'
    if (typeof value === 'number' && !Number.isFinite(value)) return `<not plain: ${value}>`
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return `<not plain: ${typeof value}>`
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    const prototype = Object.getPrototypeOf(value) as object | null
    // why: an answer from another environment has that one's Object.prototype, so a plain object is told by its prototype having none.
    return prototype === null || Object.getPrototypeOf(prototype) === null ? value : `<not plain: ${Object.prototype.toString.call(value)}>`
  })
  on('command.run', { command: 'noun' }, async ($, e) => {
    const { op, args } = JSON.parse(e.args) as { op: Op; args: never }
    const ask: Record<Op, () => Promise<unknown>> = {
      flow: () => $.workingAgreement.flow(args), verifyRun: () => $.workingAgreement.verifyRun(args), verifyTree: () => $.workingAgreement.verifyTree(args),
      enqueueRun: () => $.workingAgreement.enqueueRun(args), step: () => $.workingAgreement.step(args), writeIssue: () => $.workingAgreement.writeIssue(args),
      release: () => $.workingAgreement.release(args), beat: () => $.workingAgreement.beat(), allowRemoteCommands: () => $.workingAgreement.allowRemoteCommands(),
    }
    const answer = await ask[op]().then(value => ({ value }), (error: unknown) => ({ thrown: String(error) }))
    return { text: encode(answer) }
  })
  on('command.run', { command: 'noun-marks' }, () =>
    ({ text: encode({ map: new Map([[1, 2]]), date: new Date(0), nan: NaN, call: () => 1, none: undefined, plain: [{ a: null, b: 'x' }] }) }))
} }

/**
 * Encodes a sample of each kind of value through the caller plugin, as it encodes an answer.
 * @param $ - The test engine, loaded with the caller plugin.
 * @returns The sample as it reaches the test body.
 */
export async function readMarks($: Engine): Promise<unknown> {
  return JSON.parse((await $.command.run({ command: 'noun-marks', args: '', ...entry })).text ?? '{}')
}

/**
 * Calls an op of the core's noun from the caller plugin's hook, which reaches the core's own hook on the op.
 * @param $ - The test engine, loaded with the caller plugin.
 * @param op - The op.
 * @param args - Its input.
 * @returns The answer, what JSON has no form for written as a mark.
 * @throws When the call threw, with its error.
 */
export async function callNoun($: Engine, op: Op, args: unknown = null): Promise<unknown> {
  const run = await $.command.run({ command: 'noun', args: JSON.stringify({ op, args }), ...entry })
  const answer = JSON.parse(run.text ?? '{}') as { value?: unknown; thrown?: string }
  if (answer.thrown !== undefined) throw new Error(answer.thrown)
  return answer.value
}
