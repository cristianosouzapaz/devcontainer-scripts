import { formatErrorLine } from '../lib/result'
import type { EnginePort } from './engine-port'

/** Where a text offered for the prompt box ended up: ready to enter, beside the user's kept draft, in a box that differs from it, or nowhere. */
export type BoxOffer =
  | { kind: 'ready' }
  | { kind: 'kept' }
  | { kind: 'differs' }
  | { kind: 'refused'; cause: string }

/** The one wording for a fill whose box is not exactly the offered text: a race and a rewriting hook look the same to the mod. */
export const boxDiffers = 'The prompt box differs from the start prompt; check it before Enter'

/**
 * Puts a text in the prompt box as a draft for the user to enter, never submitting it: an empty box gets one append, a box holding
 * anything keeps it and gets nothing, and no second fill corrects what the box then holds.
 * @param port - The engine calls.
 * @param text - The text to offer.
 * @returns Where the text ended up, with the cause when the box took nothing.
 */
export async function offerInBox(port: EnginePort, text: string): Promise<BoxOffer> {
  const draft = await port.readPrompt().catch((error: unknown) => new Error(`reading the prompt box failed: ${formatErrorLine(error)}`))
  if (draft instanceof Error) return { kind: 'refused', cause: draft.message }
  if (draft) return { kind: 'kept' }
  const filled = await port.fillPrompt(text)
  if ('thrown' in filled) return { kind: 'refused', cause: filled.thrown }
  if (!filled.isFilled) return { kind: 'refused', cause: describeRefusal(filled.refusal) }
  return filled.text === text ? { kind: 'ready' } : { kind: 'differs' }
}

/**
 * Names why the box took nothing.
 * @param refusal - The engine's own cause; absent on a hook's refusal.
 * @returns The cause as the user reads it.
 */
function describeRefusal(refusal: 'no_composer' | 'dialog' | undefined): string {
  if (refusal === 'no_composer') return 'the session has no prompt box'
  if (refusal === 'dialog') return 'a dialog holds the prompt box'
  return 'a plugin hook kept it out, with no cause given'
}
