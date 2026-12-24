/** One set of `/flow` subcommands, as one hook answers them. */
export interface FlowSubcommands {
  /** The subcommands that only read, or draw the pane or a view, so a copy that is not live still answers them. */
  reads: readonly string[]
  /** The subcommands only the user runs, at the local terminal or, when enabled, through Remote Control. */
  humanOnly: readonly string[]
  /** The subcommands that change this session's own flow, step or role, which the running turn's guards judge against. */
  ownState: readonly string[]
  /** The subcommands whose answer is for the person alone. */
  displayOnly: readonly string[]
}

/** The `/flow` subcommands the core answers; any other goes on down the hook chain. */
export const coreFlowSubcommands: FlowSubcommands = {
  reads: ['', 'status', 'progress'],
  humanOnly: ['setup-labels', 'trivial', 'follow-up', 'approve', 'handoff', 'skip', 'claim'],
  ownState: ['handoff', 'trivial', 'follow-up', 'skip', 'approve', 'claim'],
  displayOnly: ['status', 'progress'],
}

/**
 * Tells whether a hook's set answers a `/flow` subcommand.
 * @param subcommands - The set.
 * @param subcommand - The subcommand's word.
 * @returns Whether the set names it.
 */
export function isAnswered(subcommands: FlowSubcommands, subcommand: string): boolean {
  return subcommands.reads.includes(subcommand) || subcommands.humanOnly.includes(subcommand)
}
