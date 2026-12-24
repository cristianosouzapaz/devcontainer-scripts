import './world'
export * from '../../.claude-plugin/types/working-agreement/tests/support/reload'

/**
 * Stands for the core beneath a direct call of the layer's `/flow`: the subcommands these calls make are the layer's, so it never answers.
 * @returns Nothing the layer would read.
 * @throws Always, when a call reaches it.
 */
export async function coreOnly(): Promise<never> {
  throw new Error('a layer /flow subcommand reached the core')
}
