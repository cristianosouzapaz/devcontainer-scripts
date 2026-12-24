/** The delegation layer's host-held state, the core's DelegationHostState. */
// why: the validator reads this file in place as the layer's contract and refuses an import in it, so the shape is spelled here.
export interface LayerHostState { turnEndKeys: string[] }

/** A row of the layer's section in the Flow pane: its key, how it weighs, the mark before its state, the state, and the issues it names. */
export interface SectionRow {
  key: string; severity: 'info' | 'warn' | 'error'; mark: 'current' | 'waitingApproval' | 'failed' | 'rewritten' | null; state: string; issues: number[]
}

declare module 'claude-code' {
  interface PluginState {
    'working-agreement-delegation': { delegation: LayerHostState; section: SectionRow[] | null }
  }
}
