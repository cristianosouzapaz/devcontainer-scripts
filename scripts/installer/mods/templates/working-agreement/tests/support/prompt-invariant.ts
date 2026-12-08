import { handoffResumeLead } from '../../hooks/features/handoff'

/** The prompts the mod submitted in the running test that are not the handoff's continuation, which the kit's wrapper fails the test on. */
export const promptFaults: string[] = []

/** Every prompt of the mod this check saw in the running test, so a test can tell that a path reaches it. */
export const checkedPrompts: string[] = []

/**
 * Checks a prompt the mod submitted: the mod submits no prompt into any session, but for the handoff's continuation.
 * @param text - The prompt's text.
 */
export function checkOwnPrompt(text: string): void {
  checkedPrompts.push(text)
  if (!text.startsWith(handoffResumeLead)) promptFaults.push(text)
}
