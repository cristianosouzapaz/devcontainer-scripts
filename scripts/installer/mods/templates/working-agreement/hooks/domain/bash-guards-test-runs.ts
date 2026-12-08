import { commandName, interpreter } from './shell-parse'
import { listTexts, findInLine } from './bash-guards'

// why: Words that run the next word as the test runner; the parser already skips env, exec, time, nice, nohup, timeout, sudo and command.
const packageRunners = new Set(['npx', 'pnpx', 'bunx'])

/**
 * Tells whether a word runs a Verify runner: the same program, or the same script by any path that ends in the runner's.
 * @param word - A command word or an interpreter's script operand.
 * @param runner - The first word of a Verify command.
 * @returns Whether the word runs that runner.
 */
function runsRunner(word: string, runner: string): boolean {
  const [path, target] = [word, runner].map(text => text.replace(/^(\.\/)+/, ''))
  return target!.includes('/') ? path === target || path!.endsWith(`/${target}`) : commandName(path!) === target
}

/**
 * Lists the commands a run may start: the command itself, and the one a package runner runs from its next word, as npx, pnpm exec or
 * dlx, bun run or x, yarn exec or run, npm exec or run do, and as pnpm and yarn do with an unknown word, which they run as a script or binary.
 * @param argv - The command, head first.
 * @returns The command, and the command it may run, head first.
 */
function listRunVariants(argv: string[]): string[][] {
  const name = commandName(argv[0] ?? '')
  const operand = argv.findIndex((word, index) => index > 0 && !word.startsWith('-'))
  if (packageRunners.has(name)) return [operand < 0 ? [] : argv.slice(operand)]
  if (operand < 0) return [argv]
  const isRunWord = /^(exec|dlx|run|x|run-script)$/.test(argv[operand]!)
  if (['pnpm', 'yarn', 'bun', 'npm'].includes(name) && isRunWord) return [argv, argv.slice(operand + 1)]
  return name === 'pnpm' || name === 'yarn' ? [argv, argv.slice(operand)] : [argv]
}

/**
 * Lists the words that may stand in a command's subcommand position: its first operand, and the next one too while the word before it
 * is an option that may have taken it as its value, as `--prefix x` does, since no grammar of the runner is known.
 * @param words - The words after the program.
 * @returns The candidates, in order.
 */
function listSubcommandCandidates(words: readonly string[]): string[] {
  const takesValue = (word: string | undefined): boolean => word !== undefined && word.startsWith('-') && word !== '--' && !word.includes('=')
  const first = words.findIndex(word => !word.startsWith('-'))
  if (first < 0) return []
  const rest = words.slice(first + 1)
  return takesValue(words[first - 1]) ? [words[first]!, ...listSubcommandCandidates(rest)] : [words[first]!]
}

/**
 * Tells whether a run's words after the program match a configured invocation: an option as the configured next word, such as --tier,
 * may take any value, so any run matches; a configured subcommand matches only where a subcommand may stand, so `npm view test` is not
 * `npm test`; and a run with no operand runs the program's default.
 * @param words - The run's words after the program.
 * @param second - The configured word after the program, if any.
 * @returns Whether the run matches.
 */
function matchesInvocation(words: readonly string[], second: string | undefined): boolean {
  const candidates = listSubcommandCandidates(words)
  return second === undefined || second.startsWith('-') || candidates.length === 0 || candidates.includes(second)
}

/**
 * Names the heavy test run a simple command starts: Bats, the engine's plugin test, or a Verify command's program, matched as the head
 * first, so a configured interpreter such as `node --test` is caught, then as an interpreter's script, with the configured invocation.
 * @param argv - The command, head first.
 * @param runners - The Verify config's commands.
 * @returns The run as written, or undefined when the command starts none.
 */
function findCommandHeavyTestRun(argv: string[], runners: readonly (readonly string[])[]): string | undefined {
  const head = argv[0]
  if (head === undefined) return undefined
  if (commandName(head) === 'claude' && argv.slice(1).join(' ').includes('plugin test')) return 'claude plugin test'
  const scriptAt = interpreter.test(commandName(head)) ? argv.findIndex((word, index) => index > 0 && !word.startsWith('-')) : -1
  for (const at of [0, scriptAt].filter(index => index >= 0)) {
    const program = argv[at]!
    if (commandName(program) === 'bats') return program
    const words = argv.slice(at + 1)
    const runner = runners.find(([first, second]) => runsRunner(program, first!) && matchesInvocation(words, second))
    const second = runner?.[1]
    if (runner) return second !== undefined && !second.startsWith('-') && listSubcommandCandidates(words).includes(second) ? `${program} ${second}` : program
  }
  return undefined
}

/**
 * Names the first heavy test run a command starts, which outside the Verify queue would share the host with a queued run:
 * Bats, the engine's plugin test, or a command of the project's Verify config.
 * @param command - The raw Bash command.
 * @param runners - The Verify config's commands.
 * @returns The run as written, or undefined when the command starts none.
 */
export function findHeavyTestRun(command: string, runners: readonly (readonly string[])[] = []): string | undefined {
  return findInLine(command, entry => listRunVariants(listTexts(entry.argv)).map(argv => findCommandHeavyTestRun(argv, runners)).find(Boolean))
}
