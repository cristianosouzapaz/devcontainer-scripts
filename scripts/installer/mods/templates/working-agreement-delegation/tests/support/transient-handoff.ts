import './world'
import { mailBox, readBox } from './mail'
import type { World } from './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/transient-handoff'

/**
 * Reads the coordinator mail about the unit's handoff failures, in the order it arrived.
 * @param world - The world.
 * @returns The bodies.
 */
export const failureNotices = (world: World): string[] => readBox(world, mailBox('coordinator-coord'), 'new').map(mail => mail.body).filter(body => body.includes('handoff fail'))
