import { isSafeInteger } from '../lib/guards'

/** The `/config` key of the machine's Verify slot count. */
export const verifySlotsKey = 'working-agreement.verifySlots'

/** The slot count as the plugin's configuration gave it, unchecked: a value the CLI or a hand edit wrote skips the `/config` hook. */
const verifySlotsConfig: { value: unknown } = { value: 1 }

/**
 * Keeps the configured Verify slot count, read from the plugin's configuration; an absent option is the default, 1.
 * @param value - The configured option, as given.
 */
export function setVerifySlots(value: unknown): void {
  verifySlotsConfig.value = value ?? 1
}

/**
 * Tells why a Verify slot count is refused, or null for an integer of at least 1.
 * @param value - The value.
 * @returns The refusal, naming the rule, the value and the option.
 */
export function refuseVerifySlots(value: unknown): string | null {
  return isSafeInteger(value) && value >= 1 ? null : `${verifySlotsKey} must be an integer of at least 1; it is ${JSON.stringify(value)}.`
}

/**
 * Reads the machine's Verify slot count, judged when a Verify, run or merge gate queues, never trusted to the `/config` hook alone.
 * @returns The count, or why it is refused.
 */
export function readVerifySlots(): { kind: 'ok'; slots: number } | { kind: 'refused'; error: string } {
  const value = verifySlotsConfig.value
  const refusal = refuseVerifySlots(value)
  return refusal === null && typeof value === 'number' ? { kind: 'ok', slots: value } : { kind: 'refused', error: refusal ?? `${verifySlotsKey} is not a number.` }
}

/**
 * Words what a deadline hit means for the slot count: a run that did not finish may have only been starved by the machine's other
 * slots, so the count is named as what to lower; an exit of 75 names its own cause in the command's last lines.
 * @returns The sentence, naming the option and its value.
 */
export function describeSlotLoad(): string {
  return `If the machine was loaded, lower ${verifySlotsKey} (now ${JSON.stringify(verifySlotsConfig.value)}).`
}

/**
 * Tells why a command's end judges no tree, or null when it does: an exit of 75 points at the command's last lines, which name the
 * cause, and the deadline says the run did not finish; neither is a red.
 * @param outcome - The command's outcome.
 * @returns The reason, or null.
 */
export function describeUnjudged(outcome: { kind: string; code?: number | null; minutes?: number }): string | null {
  if (outcome.kind === 'timeout') return `hit the ${outcome.minutes ?? ''} min deadline`.replace('  ', ' ')
  return outcome.kind === 'fail' && outcome.code === 75 ? 'exited 75; its last lines say why' : null
}

/**
 * Tells whether a command's end judges no tree: an exit of 75 or the deadline.
 * @param outcome - The command's outcome.
 * @returns Whether it is unjudged.
 */
export function isUnjudged(outcome: { kind: string; code?: number | null; minutes?: number }): boolean {
  return describeUnjudged(outcome) !== null
}
