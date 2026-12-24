// why: `../../types` in the layer's own and copied files finds this file before the folder beside it, so both read the core's one contract; the folder's contract may import nothing.
export type * from './.claude-plugin/types/working-agreement'
