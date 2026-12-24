import type { WorkingAgreement, WorkingAgreementRemoteCommands } from '../../types'
import { moduleState } from '../lib/module-state'
import type { EnginePort } from './engine-port'
import { unknownAnswers } from './noun-unknown'

/** When the core's tick last ran in this load, null before its first. */
const coreBeat = moduleState(() => ({ at: null as number | null }))
/** Why the base has no answer: none of the core's hooks on the op ran. */
const unanswered = 'no hook of the working-agreement core answered this call'

/**
 * Notes that the core's tick ran.
 * @param at - The tick's time, in epoch ms.
 */
export function noteCoreTick(at: number): void {
  coreBeat.at = at
}

/**
 * Reads op 8's answer: whether the user's human-only `/flow` commands may arrive through Remote Control.
 * @param port - The engine calls.
 * @returns Allowed, denied, or unknown when the setting cannot be read.
 */
export async function readRemoteCommands(port: EnginePort): Promise<WorkingAgreementRemoteCommands> {
  const allowed = await port.readAllowRemoteCommands()
  return allowed === null ? { kind: 'unknown' } : { kind: allowed ? 'allowed' : 'denied' }
}

/**
 * Builds the core's noun, which `engine.create` adds to `$`. The core's own hooks answer every op but the beat, so these answer only a
 * call that none of those hooks ran for, which has no answer to give.
 * @returns The noun's ops.
 */
export function createWorkingAgreement(): WorkingAgreement {
  return {
    flow: async args => unknownAnswers.flow(args, unanswered),
    verifyRun: async () => unknownAnswers.verifyRun(unanswered),
    verifyTree: async () => unknownAnswers.verifyTree(unanswered),
    enqueueRun: async () => unknownAnswers.enqueueRun(unanswered),
    step: async () => unknownAnswers.step(unanswered),
    writeIssue: async () => unknownAnswers.writeIssue(unanswered),
    release: async () => unknownAnswers.release(unanswered),
    beat: async () => coreBeat.at === null ? { kind: 'none' } : { kind: 'beat', at: coreBeat.at },
    allowRemoteCommands: async () => unknownAnswers.allowRemoteCommands(),
  }
}
