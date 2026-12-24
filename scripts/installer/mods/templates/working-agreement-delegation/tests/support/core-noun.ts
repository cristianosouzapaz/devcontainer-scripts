import type { WorkingAgreement } from '../../types'
import type { EnginePort } from '../../hooks/core/engine-port'
import { formatError, formatErrorLine } from '../../hooks/lib/result'
import { enqueueRun, readRun, readTreeVerdict } from '../../.claude-plugin/types/working-agreement/hooks/core/gate-runs'
import { createWorkingAgreement, readRemoteCommands } from '../../.claude-plugin/types/working-agreement/hooks/core/noun'
import { readFlow } from '../../.claude-plugin/types/working-agreement/hooks/core/noun-flow'
import { writeThroughIssueTool } from '../../.claude-plugin/types/working-agreement/hooks/core/noun-issue'
import { unknownAnswers } from '../../.claude-plugin/types/working-agreement/hooks/core/noun-unknown'
import { applyUserStep } from '../../.claude-plugin/types/working-agreement/hooks/core/noun-step'
import { startObservation } from '../../.claude-plugin/types/working-agreement/hooks/core/record-paths-pure'
import { releaseUnit } from '../../.claude-plugin/types/working-agreement/hooks/core/unit-release'
import { createTestPort } from '../../.claude-plugin/types/working-agreement/tests/support/world'
import type { World } from '../../.claude-plugin/types/working-agreement/tests/support/world'

/** What the core's ports of each world read or listed, in order; the layer's own ports note nothing. */
const coreReads = new WeakMap<World, string[]>()

/**
 * Lists the paths the core's ports of a world read or listed so far, so a row can tell them from the layer's own.
 * @param world - The world.
 * @returns The paths, one entry per read or listing, in order.
 */
export const listCoreReads = (world: World): readonly string[] => coreReads.get(world) ?? []

/**
 * Builds a port for one of the core's own hooks beneath the layer; the core builds one for each call, so one kept between calls would hide
 * a second read.
 * @param world - The world.
 * @returns The port, which notes each path it reads or lists and keeps the commands the engine would queue.
 */
export function buildCorePort(world: World): EnginePort {
  const port = createTestPort(world)
  const noted = coreReads.get(world) ?? []
  coreReads.set(world, noted)
  const files: typeof port.files = { ...port.files,
    read: path => { noted.push(path); return port.files.read(path) },
    list: path => { noted.push(path); return port.files.list(path) } }
  // why: the core keeps its path and hash memos by a port's own directory read, which every port of a world shares.
  return { ...startObservation({ ...port, files }), runSlashCommand: async (command, args) => {
    world.commands.push(command)
    world.commandArgs.push(args ?? '')
  } }
}

/**
 * Builds the core's noun for a world that loads the layer alone: every op runs the core's own function on the world and, when that throws,
 * answers the op's unknown kind, as the core's hook on the op does. An argument no plugin call carries still fails the test.
 * @param world - The world.
 * @returns The noun.
 */
export function createCoreNoun(world: World): WorkingAgreement {
  const buildPort = (): EnginePort => buildCorePort(world)
  return {
    flow: async args => { checkPlain(args); return readFlow(buildPort(), args).catch(error => unknownAnswers.flow(args, formatError(error))) },
    verifyRun: async ({ runId }) => readRun(buildPort(), runId).catch(error => unknownAnswers.verifyRun(formatError(error))),
    verifyTree: async gate => { checkPlain(gate); return readTreeVerdict(buildPort(), gate).catch(error => unknownAnswers.verifyTree(formatError(error))) },
    enqueueRun: async request => { checkPlain(request); return enqueueRun(buildPort(), request).catch(error => unknownAnswers.enqueueRun(formatError(error))) },
    step: async args => { checkPlain(args); return applyUserStep(buildPort(), args).catch(error => unknownAnswers.step(formatError(error))) },
    writeIssue: async args => { checkPlain(args); return writeThroughIssueTool(buildPort(), args).catch(error => unknownAnswers.writeIssue(formatError(error))) },
    release: async args => { checkPlain(args); return releaseUnit(buildPort(), args).catch(error => unknownAnswers.release(formatErrorLine(error))) },
    beat: createWorkingAgreement().beat,
    allowRemoteCommands: async () => readRemoteCommands(buildPort()).catch(() => unknownAnswers.allowRemoteCommands()),
  }
}

/**
 * Fails on an argument the engine could not carry from one plugin to another: anything JSON writes as something else, or leaves out.
 * @param value - The argument.
 */
function checkPlain(value: unknown): void {
  const refused = findNotPlain(value)
  if (refused !== undefined) throw new Error(`the layer handed the core's noun a value no plugin call carries: ${refused}`)
}

/**
 * Finds the first value in a structure that is no plain data.
 * @param value - The structure.
 * @param path - Where it stands in the argument.
 * @returns Where the value is and what it is, or undefined when every one is plain; an undefined field is plain, since the call leaves it out.
 */
function findNotPlain(value: unknown, path = 'argument'): string | undefined {
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : `${path} is ${value}`
  if (typeof value !== 'object') return `${path} is a ${typeof value}`
  const prototype = Object.getPrototypeOf(value) as object | null
  if (!Array.isArray(value) && prototype !== null && Object.getPrototypeOf(prototype) !== null) return `${path} is ${Object.prototype.toString.call(value)}`
  for (const [key, field] of Object.entries(value)) {
    const refused = findNotPlain(field, `${path}.${key}`)
    if (refused !== undefined) return refused
  }
  return undefined
}
