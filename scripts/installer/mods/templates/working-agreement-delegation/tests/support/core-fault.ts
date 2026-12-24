import type { Engine, Plugin } from 'claude-code/testing'

/** How the core's op 1 is made to answer: as its hook's `.catch` answers a failure, or denied by another plugin. */
type Fault = 'failed' | 'denied'

// why: a prepend module's hook runs before the core's own, so it stands in for a failed op-1 hook and for a plugin that denies the call; it runs in its own environment, which gets this function's text alone, so the fault is armed by a command.
export const coreFault: Plugin = { name: 'core-fault', tier: 'prepend', register: on => {
  const fault = { kind: 'failed', left: 0, only: '' }
  on('command.run', { command: 'core-fault' }, (_$, e) => {
    const [kind = '', left = '0', only = ''] = e.args.split(' ')
    fault.kind = kind
    fault.left = Number(left)
    fault.only = only
    return { text: 'armed' }
  })
  on('workingAgreement.flow', (_$, e, next) => {
    if (fault.left <= 0 || (fault.only !== '' && (e.form === 'list' || String('fields' in e ? e.fields : '') !== fault.only))) return next(e)
    fault.left -= 1
    if (fault.kind === 'denied') return { deny: 'not this session' }
    const fields = e.form === 'list' ? [] : e.fields ?? ['boundary', 'route', 'handoff']
    return { value: { failed: 'the hook timed out', ...Object.fromEntries(fields.map(field => [field, { kind: 'unreadable', why: 'the hook timed out' }])) } }
  })
} }

/** A plugin that denies the core's beat. */
export const deniedBeat: Plugin = { name: 'denied-beat', tier: 'prepend', register: on => {
  on('workingAgreement.beat', () => ({ deny: 'not this session' }))
} }

/** A plugin that withholds the core's noun from every other one. */
export const withheldCore: Plugin = { name: 'fixture-gate', tier: 'prepend', register: on => {
  on('engine.create', async (_$, e, next) => {
    // why: the engine loads an engine.create hook in this form only, its value of next(e) destructured by plain names.
    const { workingAgreement, ...beneath } = await next(e)
    void workingAgreement
    return { ...beneath }
  })
} }

/**
 * Makes the next op-1 calls fail or be denied.
 * @param $ - The test engine, loaded with the fault plugin.
 * @param kind - How they answer.
 * @param count - How many calls, every later one with no count.
 * @param only - The one field a call must ask for alone to be answered so; every call with none.
 */
export async function failCore($: Engine, kind: Fault, count = Number.MAX_SAFE_INTEGER, only = ''): Promise<void> {
  await $.command.run({ command: 'core-fault', args: `${kind} ${count} ${only}`.trim(), origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
}
