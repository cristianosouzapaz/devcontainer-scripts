import { formatErrorLine } from '../lib/result'
import type { EnginePort } from './engine-port'

/** Where a text offered for the prompt box ended up: ready to enter, beside the user's kept draft, in a box that differs from it, or nowhere. */
type BoxOffer =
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
async function offerInBox(port: EnginePort, text: string): Promise<BoxOffer> {
  const draft = await port.readPrompt().catch((error: unknown) => new Error(`reading the prompt box failed: ${formatErrorLine(error)}`))
  if (draft instanceof Error) return { kind: 'refused', cause: draft.message }
  if (draft) return { kind: 'kept' }
  const filled = await port.fillPrompt(text)
  if ('thrown' in filled) return { kind: 'refused', cause: filled.thrown }
  if (!filled.isFilled) return { kind: 'refused', cause: describeRefusal(filled.refusal) }
  return filled.text === text ? { kind: 'ready' } : { kind: 'differs' }
}

/**
 * Puts a start prompt in the prompt box as a draft, never submitting it, and words where it waits for a command's reply: the user enters
 * it when the session is ready, so nothing is kept, queued or entered later by the mod.
 * @param port - The engine calls.
 * @param text - The start prompt.
 * @returns What the command's reply adds: where the prompt waits, or why the box does not hold it, with the prompt to send.
 */
export async function offerStartPrompt(port: EnginePort, text: string): Promise<string> {
  const offer = await offerInBox(port, text)
  if (offer.kind === 'ready') return '\nIts start prompt is in the prompt box, ready for Enter.'
  if (offer.kind === 'differs') return `\n${boxDiffers}; the start prompt is:\n${text}`
  const why = offer.kind === 'kept' ? 'Your draft in the prompt box was kept, so the start prompt was not put there' : `The prompt box took no start prompt: ${offer.cause}`
  return `\n${why}; to start, send:\n${text}`
}

/**
 * Names why the box took nothing.
 * @param refusal - The engine's own cause; absent on a hook's refusal.
 * @returns The cause as the user reads it.
 */
function describeRefusal(refusal: 'no_composer' | 'dialog' | 'unanswered' | undefined): string {
  if (refusal === 'no_composer') return 'the session has no prompt box'
  if (refusal === 'dialog') return 'a dialog holds the prompt box'
  if (refusal === 'unanswered') return 'no app answered the fill, so the text may have landed in the box'
  return 'a plugin hook kept it out, with no cause given'
}
