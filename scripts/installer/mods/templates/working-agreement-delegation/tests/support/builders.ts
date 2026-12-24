import './world'
import type { Options } from './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/builders'

/**
 * Builds the options of a repository with a ruleset requiring signed commits, which keeps `no signed-commit ruleset` out of a delegation scope.
 * @returns The world options, fresh for each test.
 */
export function guarded(): Options {
  return { rules: [{ ruleset_id: 7, type: 'required_signatures' }], rulesets: [{ id: 7, current_user_can_bypass: 'never' }] }
}
