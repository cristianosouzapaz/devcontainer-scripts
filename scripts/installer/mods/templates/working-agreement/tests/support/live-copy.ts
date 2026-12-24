import type { EngineInterface, ToolSpec } from 'claude-code'

import { liveMarkerStates } from './live-marker-states'

import { registerSurface, toolClasses } from '../../hooks/tool-catalog'
import type { ToolClass } from '../../hooks/core/engine-port'
import type { Options, World } from './world'

/** Where a case puts something other than a marker file: a marker that is a dangling link, or a `.devkit` that is a file. */
export type MarkerLayout = 'dangling-link' | 'parent-file'

/** One case of the shared marker fixture: the marker's content (null: no file), its layout, its reading, and the state a refusal names. */
export interface MarkerCase { name: string; content: string | null; layout?: MarkerLayout; reading: 'live' | 'not live'; names?: string }

/** What the world's GitHub, git and host boundaries recorded as written. */
export interface BoundaryWrites { github: string[]; git: string[]; host: string[] }

/** The marker's path in the world, under the default project root. */
export const markerFile = `/workspace/${liveMarkerStates.path}`
/** The directory the marker lives in. */
const markerDirectory = markerFile.slice(0, markerFile.lastIndexOf('/'))

/** Every case of the shared fixture, the one definition of a live copy both readers' tests read. */
const markerCases: readonly MarkerCase[] = liveMarkerStates.cases as MarkerCase[]

const ghWriteVerbs = new Set(['create', 'edit', 'comment', 'close', 'reopen', 'delete', 'transfer', 'lock', 'unlock', 'pin', 'unpin', 'merge', 'review', 'ready', 'clone', 'develop'])
// why: a REST call that carries fields is a POST unless it names its method.
const ghFieldFlags = /^(-f|-F|--field|--raw-field|--input)(=|$)/
const gitWrites = new Set(['commit', 'commit-tree', 'merge', 'push', 'update-ref', 'checkout', 'switch', 'reset', 'tag', 'rebase', 'cherry-pick', 'revert', 'add', 'rm',
  'mv', 'clean', 'apply', 'am', 'notes', 'pull', 'fetch', 'gc', 'prune', 'read-tree', 'mktree'])
const gitWriteSubcommands = new Set(['worktree add', 'worktree remove', 'worktree move', 'worktree prune', 'worktree lock', 'stash push', 'stash pop', 'stash apply', 'stash drop'])
// why: a herdr call that only reads names one of these verbs; any other starts, types into, renames or closes something on the host.
const herdrReads = new Set(['get', 'read', 'wait', 'list'])

/**
 * Lists the not-live cases of the shared fixture, each with the state its refusal names.
 * @returns The cases.
 */
export const listNotLive = (): (MarkerCase & { names: string })[] => markerCases.filter((each): each is MarkerCase & { names: string } => each.reading === 'not live' && !!each.names)

/**
 * Lists the live cases of the shared fixture.
 * @returns The cases.
 */
export const listLive = (): MarkerCase[] => markerCases.filter(each => each.reading === 'live')

/**
 * Places a fixture case's marker in the world's file system, or removes it for no marker; a `.devkit` that is a file replaces the
 * directory. A dangling link is the world's own, from markerOptions.
 * @param world - The world.
 * @param content - The marker's content, null for no file.
 * @param layout - The case's layout, if any.
 */
export function placeMarker(world: Pick<World, 'files'>, content: string | null, layout?: MarkerLayout): void {
  world.files.delete(markerDirectory)
  world.files.delete(markerFile)
  if (layout === 'parent-file') world.files.set(markerDirectory, '{"state":"live"}\n')
  else if (content !== null) world.files.set(markerFile, content)
}

/**
 * Builds the options a case's layout needs at the world's creation: a dangling link at the marker's path.
 * @param marker - The case.
 * @returns The options it adds.
 */
export const markerOptions = (marker: Pick<MarkerCase, 'layout'>): Options => marker.layout === 'dangling-link' ? { symlinks: { [markerFile]: null } } : {}

/**
 * Fills the core's class map by registering its surface against an engine that only records, since the kit loads its own copy of the
 * plugin, and answers the names of one class.
 * @param toolClass - The class.
 * @returns The names the map classes so, in registration order.
 */
export async function listToolsOfClass(toolClass: ToolClass): Promise<string[]> {
  const engine = { tool: { register: async (_spec: ToolSpec) => {} }, command: { register: async () => {} } } as unknown as EngineInterface
  await registerSurface(engine)
  return [...toolClasses].filter(([, declared]) => declared === toolClass).map(([name]) => name)
}

/**
 * Tells whether a gh run writes GitHub.
 * @param words - The run's words.
 * @returns Whether it writes.
 */
function isGithubWrite(words: readonly string[]): boolean {
  if (words[0] !== 'gh') return false
  if (words[1] !== 'api') return ghWriteVerbs.has(words[2] ?? '')
  const methodAt = words.findIndex(word => word === '-X' || word === '--method' || word.startsWith('--method=') || /^-X[A-Z]/.test(word))
  if (methodAt >= 0) {
    const word = words[methodAt]!
    const method = word.includes('=') ? word.split('=')[1] : word.length > 2 && word.startsWith('-X') ? word.slice(2) : words[methodAt + 1]
    return (method ?? '').toUpperCase() !== 'GET'
  }
  // why: a mutation is the only GraphQL write.
  if (words.includes('graphql')) return words.join(' ').includes('mutation')
  return words.some(word => ghFieldFlags.test(word))
}

/**
 * Tells whether a git run writes a ref, the index, a worktree or a remote.
 * @param words - The run's words.
 * @returns Whether it writes.
 */
function isGitWrite(words: readonly string[]): boolean {
  if (words[0] !== 'git') return false
  const rest = words.slice(1)
  // why: -C and its directory come before the subcommand, and the world already drops -c pairs.
  const at = rest.findIndex((word, index) => !word.startsWith('-') && rest[index - 1] !== '-C')
  const subcommand = rest[at] ?? ''
  if (gitWrites.has(subcommand) || gitWriteSubcommands.has(`${subcommand} ${rest[at + 1] ?? ''}`)) return true
  if (subcommand === 'branch') return rest.slice(at + 1).some(word => /^-[dDmMcCf]$|^--(delete|move|copy|force)$/.test(word))
  return subcommand === 'symbolic-ref' && rest.slice(at + 1).filter(word => !word.startsWith('-')).length > 1
}

/**
 * Lists what the world's GitHub, git and host boundaries recorded as written since a mark.
 * @param world - The world.
 * @param from - The run and herdr call counts at the mark.
 * @param from.runs - How many runs the world had recorded.
 * @param from.herdr - How many herdr calls the world had recorded.
 * @returns The writes, by boundary.
 */
export function listBoundaryWrites(world: Pick<World, 'runs' | 'herdrCalls'>, from: { runs: number; herdr: number }): BoundaryWrites {
  const runs = world.runs.slice(from.runs).map(run => run.split(' '))
  return {
    github: runs.filter(isGithubWrite).map(words => words.join(' ')),
    git: runs.filter(isGitWrite).map(words => words.join(' ')),
    host: world.herdrCalls.slice(from.herdr).filter(call => !herdrReads.has(call.argv[2] ?? '')).map(call => call.argv.join(' ')),
  }
}

/**
 * Marks the world's boundary records now, for listBoundaryWrites.
 * @param world - The world.
 * @returns The run and herdr call counts.
 */
export const markBoundaries = (world: Pick<World, 'runs' | 'herdrCalls'>): { runs: number; herdr: number } => ({ runs: world.runs.length, herdr: world.herdrCalls.length })
