import { readGitOutput, runGit, runGitProcess } from '../lib/git'
import type { ProcessPort, ProcessResult } from '../lib/process'
import { fail, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { quoteWord } from '../lib/shell'
import type { HeldLock } from './host-lock'
import { bracketEffect, readOwned } from './spawn-effects'
import type { LedgerEntry } from './spawn-effects'

/** The unit a retirement sets aside: its issue, its branch at the tip read under the lock, the worktree holding it, and the retirement's stamp. */
export interface RetiredUnit { issue: number; branch: string; tip: string; worktree: string | null; stamp: string }

/** What a retirement kept: the ref holding the branch tip, the checkout moved aside with every file it held, and the steps done. */
export interface SetAside { ref: string; checkout: string | null; done: string[] }

/** How a write a signal or a timeout ended was read back: the fact that holds now, or why it proves nothing. */
type Readback = { kind: 'holds'; fact: string } | { kind: 'unproven'; fact: string }

/** Why a step was not taken once the spawn lock was lost before it. */
const lostBefore = 'this process lost the spawn lock before it'

/** The entry of a write no ledger records, as outside a hold, which settles nothing. */
const untracked: LedgerEntry = { done: () => undefined, notDone: () => undefined }

/** A retirement write a signal or a timeout ended whose read-back proves nothing, so what it changed is unknown. */
export class UncertainRetireError extends Error {
  readonly isTipKept: boolean

  /**
   * Names the steps done, the write and what its read-back saw.
   * @param message - The steps done, then the write and its read-back.
   * @param isTipKept - Whether the tip's ref was established before the write.
   */
  constructor(message: string, isTipKept: boolean) {
    super(message)
    this.isTipKept = isTipKept
  }
}

/**
 * Reads back a ref after a write that may have landed, stating only what holds now.
 * @param processes - The process runner.
 * @param args - The git read, such as `rev-parse --verify --quiet <ref>`.
 * @param judge - Words the read's exit and output as the fact that holds, or null when it contradicts the write.
 * @returns The fact, or what was seen when it proves nothing.
 */
async function readBack(processes: ProcessPort, args: string[], judge: (exitCode: number, stdout: string) => string | null): Promise<Readback> {
  const run = await runGitProcess(processes, args)
  if (!run.isOk) return { kind: 'unproven', fact: `its read-back failed (${run.error})` }
  const fact = judge(run.value.exitCode, run.value.stdout.trim())
  return fact === null ? { kind: 'unproven', fact: `git ${args.join(' ')} answered exit ${run.value.exitCode} ${JSON.stringify(run.value.stdout.trim())}` } : { kind: 'holds', fact }
}

/**
 * Sets a unit's work aside without deleting any of it: keeps its tip as `refs/retired/<n>/<stamp>`, moves its checkout to
 * `<worktree>.retired-<stamp>` and detaches that checkout's HEAD, then deletes the branch only while it still points at the tip; the
 * deletion comes last, since `update-ref -d` does not refuse a branch a checkout still holds.
 * @param processes - The process runner.
 * @param unit - The unit.
 * @param onMoved - Runs as soon as the checkout has moved, so a caller records where it is before any later step can stop.
 * @param held - The held spawn lock: the move, the detach and the branch deletion run between two round trips to its holder, and every
 * git write is recorded in its hold's ledger, settled from the write's own proof.
 * @returns What was kept, or the step that failed with the steps done and where the checkout and branch are kept.
 * @throws An UnprovenEffectError when the lock was lost while the move, the detach or the branch deletion ran, an UncertainRetireError
 * when a write's read-back proves nothing, and the rejection of any git call that writes, so its effect is unknown.
 */
export async function setUnitAside(processes: ProcessPort, unit: RetiredUnit, onMoved: (checkout: string) => Promise<void>, held: HeldLock | null): Promise<Result<SetAside>> {
  const ref = `refs/retired/${unit.issue}/${unit.stamp}`
  const done: string[] = []
  const checkout = unit.worktree === null ? null : `${unit.worktree}.retired-${unit.stamp}`
  const stop = (step: string, reason: string, at: string | null): Result<SetAside> => fail([...done,
    at === null ? `branch ${unit.branch} kept` : `checkout kept at ${quoteWord(at)} and branch ${unit.branch} kept`, `${step} failed: ${reason}`].join('; '))
  const settleDone = (entry: LedgerEntry, fact: string): void => {
    done.push(fact)
    entry.done(fact)
  }
  // why: an ended write may have landed, so its read-back judges it, never a refusal, and only while the hold is proven, as a rival may have made the state it read.
  const uncertain = async (entry: LedgerEntry, step: string, run: Extract<ProcessResult, { isOk: false }>, read: () => Promise<Readback>): Promise<void> => {
    const seen = await readOwned(held, read) ?? { kind: 'unproven', fact: 'the spawn lock was not proven held around its read-back' }
    if (seen.kind === 'holds') return settleDone(entry, seen.fact)
    throw new UncertainRetireError([...done, `${step} did not finish (${run.error}) and ${seen.fact}, so whether it took effect is unknown`].join('; '), done.length > 0)
  }
  const keeping = held?.ledger?.open(`keeping the tip of ${unit.branch} as ${ref} was under way`, `\`git rev-parse --verify ${ref}\``) ?? untracked
  const kept = await writeGit(processes, ['update-ref', ref, unit.tip, ''])
  if (!kept.isOk && kept.kind !== 'spawn') {
    await uncertain(keeping, `keeping the tip as ${ref}`, kept, () => readBack(processes, ['rev-parse', '--verify', '--quiet', ref],
      (code, out) => code === 0 && out === unit.tip ? `tip of ${unit.branch} kept as ${ref}` : null))
  } else if (!kept.isOk || kept.value.exitCode !== 0) {
    keeping.notDone()
    return stop(`keeping the tip as ${ref}`, 'the ref cannot be written', unit.worktree)
  } else settleDone(keeping, `tip of ${unit.branch} kept as ${ref}`)
  if (unit.worktree !== null && checkout !== null) {
    // why: the HEAD is read before the move, as one moved since would detach the checkout at a commit its files do not hold.
    const head = await readGitOutput(processes, ['-C', unit.worktree, 'rev-parse', 'HEAD'])
    if (head !== unit.tip) return stop('reading the checkout\'s HEAD', head ? `it is at ${head.slice(0, 7)}, not ${unit.tip.slice(0, 7)}` : 'git cannot read it', unit.worktree)
    // why: git refuses to move a worktree that holds submodules, whose unpushed commits no ref of this repository keeps.
    const bracketed = await bracketEffect(held, `\`git worktree move ${quoteWord(unit.worktree)} ${quoteWord(checkout)}\``,
      () => runGit(processes, ['worktree', 'move', unit.worktree ?? '', checkout]), '`git worktree list`')
    if (bracketed.kind === 'lost') return stop(`moving the checkout aside to ${quoteWord(checkout)}`, lostBefore, unit.worktree)
    const moved = bracketed.value
    if (moved.exitCode !== 0) {
      bracketed.entry.notDone()
      return stop(`moving the checkout aside to ${quoteWord(checkout)}`, moved.stderr.trim() || `git exited ${moved.exitCode}`, unit.worktree)
    }
    settleDone(bracketed.entry, `checkout moved to ${quoteWord(checkout)}`)
    await onMoved(checkout)
    const detached = await bracketEffect(held, '`git update-ref --no-deref HEAD`', () => writeGit(processes, ['-C', checkout, 'update-ref', '--no-deref', 'HEAD', unit.tip]),
      `\`git -C ${quoteWord(checkout)} rev-parse --symbolic-full-name HEAD\``)
    if (detached.kind === 'lost') return stop('detaching its HEAD', lostBefore, checkout)
    if (!detached.value.isOk && detached.value.kind !== 'spawn') {
      await uncertain(detached.entry, 'detaching its HEAD', detached.value, () => readBack(processes, ['-C', checkout, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'],
        (code, out) => code === 0 && out === `${unit.tip}\nHEAD` ? `its HEAD detached at ${unit.tip.slice(0, 7)}` : null))
    } else if (!detached.value.isOk || detached.value.value.exitCode !== 0) {
      detached.entry.notDone()
      return stop('detaching its HEAD', 'git cannot write it', checkout)
    } else settleDone(detached.entry, `its HEAD detached at ${unit.tip.slice(0, 7)}`)
  }
  const deleted = await bracketEffect(held, `\`git update-ref -d refs/heads/${unit.branch}\``, () => writeGit(processes, ['update-ref', '-d', `refs/heads/${unit.branch}`, unit.tip]),
    `\`git branch --list ${unit.branch}\``)
  if (deleted.kind === 'lost') return stop(`deleting branch ${unit.branch}`, lostBefore, checkout)
  if (!deleted.value.isOk && deleted.value.kind !== 'spawn') {
    // why: a branch present now may be the undeleted one or one created since, so only its absence is a fact the retirement states.
    await uncertain(deleted.entry, `deleting branch ${unit.branch}`, deleted.value, () => readBack(processes, ['rev-parse', '--verify', '--quiet', `refs/heads/${unit.branch}`],
      code => code === 1 ? `branch ${unit.branch} is gone` : null))
    return succeed({ ref, checkout, done })
  }
  if (!deleted.value.isOk || deleted.value.value.exitCode !== 0) {
    deleted.entry.notDone()
    return stop(`deleting branch ${unit.branch}`, `it no longer points at ${unit.tip.slice(0, 7)}`, checkout)
  }
  settleDone(deleted.entry, `branch ${unit.branch} deleted`)
  return succeed({ ref, checkout, done })
}

/**
 * Runs a git call that writes, throwing a rejection that is not a signal, a timeout or a broken stream, since such a call may follow an
 * effect that landed and the caller judges it unknown.
 * @param processes - The process runner.
 * @param args - The git arguments.
 * @returns The run, or its failure when a signal, a timeout or a broken stream ended it.
 * @throws The call's rejection.
 */
async function writeGit(processes: ProcessPort, args: string[]): Promise<ProcessResult> {
  const ran = await runGitProcess(processes, args)
  if (!ran.isOk && ran.kind === 'spawn') throw ran.cause
  return ran
}
