import type { FilePort } from './files'
import { isRecord } from './guards'
import { assertNever, matchRead } from './read'
import type { Read } from './read'
import { fail, formatError, formatErrorLine, settle, succeed } from './result'
import type { Result } from './result'

/** The text a read gave. */
interface TextFound { kind: 'found'; text: string }

/** A file proven missing. */
interface TextAbsent { kind: 'absent' }

/** A read that rejected on a file not proven missing, with the rejection as thrown. */
interface TextUnreadable { kind: 'unreadable'; cause: unknown }

/** What one text read established, under D1's absence rule. */
type TextOutcome = TextFound | TextAbsent | TextUnreadable

/**
 * Reads a string field, falling back to empty.
 *
 * @param value - The value to read.
 * @returns The value when it is a string, otherwise ''.
 */
export const toStringOrEmpty = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * Reads a list of objects, dropping every entry that is not one.
 *
 * @param value - The value to read.
 * @returns The value's object entries, or none when it is not an array.
 */
export const filterRecords = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : [])

/**
 * Parses JSON from a command's output or a file; neither is the mod's own data, so callers narrow it field by field.
 *
 * @param text - The raw text.
 * @returns The parsed value, or a failure when the text is not JSON.
 */
export function parseJson(text: string): Result<unknown> {
  try {
    return succeed(JSON.parse(text))
  } catch (error) {
    return fail(`not JSON: ${formatError(error)}`)
  }
}

/**
 * Reads a file's text under D1's absence rule: a read that rejects is absence only when an exists says no and a stat finds nothing.
 * @param files - The engine's file reader.
 * @param path - The file to read.
 * @returns The text, the file's proven absence, or the rejection that leaves it unknown.
 */
async function readTextOutcome(files: FilePort, path: string): Promise<TextOutcome> {
  try {
    return { kind: 'found', text: await files.read(path) }
  } catch (error) {
    // why: an exists that rejects is what left the file unknown, so its error is the cause, never the read's.
    const exists = await files.exists(path).then(isThere => ({ isThere, error: null }), (rejected: unknown) => ({ isThere: true, error: rejected }))
    if (exists.error !== null) return { kind: 'unreadable', cause: exists.error }
    // why: a stat that fails leaves the exists' no standing, so only a stat that answers proves the file there.
    const isPresent = exists.isThere || (await settle(files.stat(path))).isOk
    return isPresent ? { kind: 'unreadable', cause: error } : { kind: 'absent' }
  }
}

/**
 * Reads a file's text, telling a proven-missing file from one that could not be read.
 * @param files - The engine's file reader.
 * @param path - The file to read.
 * @returns The text, absent only when the file is proven missing, or unreadable with the read's failure.
 */
export async function readTextFile(files: FilePort, path: string): Promise<Read<string>> {
  const read = await readTextOutcome(files, path)
  switch (read.kind) {
    case 'found': return { kind: 'found', value: read.text }
    case 'absent': return read
    case 'unreadable': return { kind: 'unreadable', failure: { what: path, error: `the read failed (${formatErrorLine(read.cause)})`, check: path } }
    default: return assertNever(read)
  }
}

/**
 * Reads a file as JSON: text that is not JSON, the empty file included, is unreadable, never absent.
 * @param files - The engine's file reader.
 * @param path - The file to read.
 * @returns The decoded value, absent only when the file is proven missing, or unreadable with why.
 */
export async function readJsonFile(files: FilePort, path: string): Promise<Read<unknown>> {
  return matchRead<string, Read<unknown>>(await readTextFile(files, path), {
    found: text => {
      const parsed = parseJson(text)
      return parsed.isOk ? { kind: 'found', value: parsed.value } : { kind: 'unreadable', failure: { what: path, error: parsed.error, check: path } }
    },
    absent: () => ({ kind: 'absent' }),
    unreadable: failure => ({ kind: 'unreadable', failure }),
  })
}

/**
 * Reads a record file and parses it: a value the parser rejects is unreadable with its defect, never absent.
 * @param files - The engine's file reader.
 * @param path - The record.
 * @param what - The record's kind, such as `spawn record`, which every failure names with the path.
 * @param parse - Turns the decoded value into the record, or its defect.
 * @returns The record, absent only when the file is proven missing, or unreadable with why.
 */
export async function readRecordFile<T>(files: FilePort, path: string, what: string, parse: (value: unknown) => Result<T>): Promise<Read<T>> {
  const named = `the ${what} ${path}`
  return matchRead<unknown, Read<T>>(await readJsonFile(files, path), {
    found: value => {
      const parsed = parse(value)
      return parsed.isOk ? { kind: 'found', value: parsed.value } : { kind: 'unreadable', failure: { what: named, error: `not a valid ${what}: ${parsed.error}`, check: path } }
    },
    absent: () => ({ kind: 'absent' }),
    unreadable: failure => ({ kind: 'unreadable', failure: { ...failure, what: named } }),
  })
}

/**
 * Reads a file's text, telling a missing file from a failed read.
 * @param files - The engine's file reader.
 * @param path - The file to read.
 * @returns The text, or undefined when the file is proven missing.
 * @throws When the read rejects and the file is not proven missing: a failed read is never absence.
 */
export async function readText(files: FilePort, path: string): Promise<string | undefined> {
  const read = await readTextOutcome(files, path)
  switch (read.kind) {
    case 'found': return read.text
    case 'absent': return undefined
    case 'unreadable': throw read.cause
    default: return assertNever(read)
  }
}

/**
 * Reads external JSON strictly: a file that is not JSON is a failed read, never absence.
 *
 * Callers keep their meaning for absence and treat a throw under their own failure policy: this session's own records
 * (its seed mirror, declarations, Verify approvals) fail the read; the observed slice ends become a failed result; best-effort
 * and display-only reads (the stored end before its write, run sidecars, the manifest, dismissals) fall back to their
 * safe direction.
 * @param files - The engine's file reader.
 * @param path - The file to read.
 * @returns The decoded value, or undefined when the file is confirmed missing.
 * @throws When the read fails, or the text is not JSON.
 */
export async function readJson(files: FilePort, path: string): Promise<unknown> {
  const read = await readTextOutcome(files, path)
  switch (read.kind) {
    case 'found': {
      const parsed = parseJson(read.text)
      if (!parsed.isOk) throw new Error(`${path}: ${parsed.error}`)
      return parsed.value
    }
    case 'absent': return undefined
    case 'unreadable': throw read.cause
    default: return assertNever(read)
  }
}
