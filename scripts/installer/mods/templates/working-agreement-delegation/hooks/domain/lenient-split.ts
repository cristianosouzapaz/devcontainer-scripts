/**
 * Where the scanner stands: in a double-quoted string, in an unquoted heredoc body, in an arithmetic expression, in a substitution or
 * backtick span whose outer command waits for its placeholder, or in a subshell.
 */
type Context = 'dq' | 'body' | 'arith' | 'sub' | 'tick' | 'paren'

/**
 * A command being read: its text, the bodies of the heredocs it opens, whether its words are only data, as a for list's are, where its
 * last `&&` or `||` ends, and the path of nested shells it runs in.
 */
interface Piece { text: string; bodies: string[]; isData: boolean; listAt?: number; scope: readonly number[] }

/**
 * An open context. A substitution or backtick span keeps the outer command, which takes the placeholder once the span closes; an
 * arithmetic expression keeps what closes it and how many parentheses it holds open.
 */
interface Frame { context: Context; outer?: Piece; placeholder?: string; close?: string; depth?: number }

/** A heredoc whose body starts on the next line: its delimiter, whether it was quoted, which keeps its body from expanding, whether tabs are stripped, and its command. */
interface PendingBody { delimiter: string; isQuoted: boolean; isTabStripped: boolean; owner: Piece }

/** A `{ … }` group being read: where its commands start among those read, and whether it opened a nested shell since a pipe feeds it. */
interface Brace { start: number; isNested: boolean }

/** The ids handed to nested shells, shared by every scan of one line so a heredoc body's shells get ids of their own. */
interface Ids { next: number }

/**
 * The scanner's state: its position, the command being read, the commands read, the open contexts, the heredocs waiting for their bodies,
 * whether a command starts here, the path of nested shells it stands in, and the open `{ … }` groups.
 */
interface ScanState {
  at: number
  piece: Piece
  pieces: Piece[]
  stack: Frame[]
  pending: PendingBody[]
  isCommandStart: boolean
  scope: readonly number[]
  braces: Brace[]
  ids: Ids
}

/** What a scan read: the commands, and for a heredoc body the text left once its substitutions are cut. */
interface Scan { pieces: Piece[]; rest: string }

/**
 * A command of a line the strict parse does not read: its text with the bodies of the heredocs it opens, its text without them, and the
 * path of nested shells it runs in: a subshell, a substitution, a group a pipe joins, or a background job each open one.
 */
export interface Segment { text: string; line: string; scope: readonly number[] }

/** A heredoc delimiter as Bash reads it: its text after quote removal, whether any part was quoted, and how many characters it spans. */
interface Delimiter { text: string; isQuoted: boolean; width: number }

// why: a heredoc operator with its optional tab strip; `<<<` is a here-string, which has no body.
const heredocOperator = /^<<(-?)[ \t]*/
// why: a `$` that opens arithmetic, a substitution or an old arithmetic form; a backslash-newline between them is removed first (Bash manual 3.1.2.1).
const dollarOpener = /^\$(?:\\\n)*(\(\(|\(|\[)/
// why: a word that opens or continues a compound command where a command would start, which runs nothing itself.
const reservedWord = /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|select|function|!|\{|\})(?=[\s;]|$)/
// why: a backslash before a space makes it part of a word, so a `#` after it does not start a comment (Bash manual 3.1.3).
const escapedSpace = /(^|[^\\])(\\\\)*\\\s$/
// why: the word a cut substitution leaves in its outer command, an expansion the judge cannot read, as the shell's own would be.
const placeholder = '$_'
/** The word a cut process substitution leaves in its outer command: a path whose content is the output of a command. */
export const processPlaceholder = '$_process'

/**
 * Makes an empty command.
 * @param scope - The path of nested shells it runs in.
 * @returns The command.
 */
const newPiece = (scope: readonly number[]): Piece => ({ text: '', bodies: [], isData: false, scope })

/**
 * Reads a heredoc delimiter word: quotes are removed, any quoted or escaped part makes the body data, and the word ends at a metacharacter.
 * @param source - The text.
 * @param start - Where the word starts.
 * @returns The delimiter, or undefined when no word follows.
 */
function readDelimiter(source: string, start: number): Delimiter | undefined {
  const state = { at: start, text: '', isQuoted: false }
  while (state.at < source.length && !/[\s;&|<>()]/.test(source[state.at]!)) {
    const char = source[state.at]!
    const close = char === '\'' || char === '"' ? source.indexOf(char, state.at + 1) : -1
    if (close > 0) {
      state.text += source.slice(state.at + 1, close)
      state.isQuoted = true
      state.at = close + 1
    } else if (char === '\\') {
      state.text += source[state.at + 1] ?? ''
      state.isQuoted = true
      state.at += 2
    } else {
      state.text += char
      state.at += 1
    }
  }
  return state.text === '' ? undefined : { text: state.text, isQuoted: state.isQuoted, width: state.at - start }
}

/**
 * Scans text into the commands it runs; a heredoc body is scanned as the inside of a double-quoted string whose quotes are text.
 * @param source - The text.
 * @param isBody - Whether the text is an unquoted heredoc body.
 * @param scope - The path of nested shells the text runs in.
 * @param ids - The ids handed to nested shells so far on this line.
 * @returns The commands, and for a body the text left with each substitution as a placeholder.
 */
function scan(source: string, isBody: boolean, scope: readonly number[], ids: Ids): Scan {
  const state: ScanState = { at: 0, piece: newPiece(scope), pieces: [], stack: isBody ? [{ context: 'body' }] : [], pending: [], isCommandStart: !isBody,
    scope, braces: [], ids }
  /** Ends the current command, keeping it when it holds anything and is no for list. */
  const cut = (): void => {
    if (state.piece.text.trim() && !state.piece.isData) state.pieces.push(state.piece)
    state.piece = newPiece(state.scope)
    state.isCommandStart = true
  }
  /**
   * Opens a nested shell inside the current path.
   * @returns The new path.
   */
  const nest = (): readonly number[] => {
    state.ids.next += 1
    return [...state.scope, state.ids.next]
  }
  /**
   * Moves commands already read into a nested shell of their own, opened inside the current path.
   * @param pieces - The commands.
   */
  const nestRead = (pieces: readonly Piece[]): void => {
    const path = nest()
    for (const piece of pieces) piece.scope = [...path, ...piece.scope.slice(state.scope.length)]
  }
  /**
   * Copies source text into the current command.
   * @param text - The text.
   */
  const keep = (text: string): void => {
    state.piece.text += text
    state.at += text.length
    if (text.trim()) state.isCommandStart = false
  }
  /**
   * Opens a substitution or backtick span: the outer command waits on the stack, and the inner command starts empty.
   * @param context - The span.
   * @param width - How many characters open it.
   * @param word - The placeholder the outer command takes.
   */
  const openSpan = (context: Context, width: number, word = placeholder): void => {
    const listAt = state.piece.listAt ?? 0
    // why: the commands before the last `&&` or `||` run before this substitution, so they are cut off first, in line order.
    if (listAt > 0 && !state.piece.isData) {
      const left = state.piece
      state.piece = { ...newPiece(left.scope), text: left.text.slice(listAt) }
      left.text = left.text.slice(0, listAt)
      state.pieces.push(left)
    }
    state.stack.push({ context, outer: state.piece, placeholder: word })
    state.scope = nest()
    state.piece = newPiece(state.scope)
    state.isCommandStart = true
    state.at += width
  }
  /** Closes a substitution or backtick span: the inner command is kept, and the outer one resumes with the placeholder in its place. */
  const closeSpan = (): void => {
    const frame = state.stack.pop()
    if (state.piece.text.trim()) state.pieces.push(state.piece)
    state.scope = state.scope.slice(0, -1)
    state.piece = frame?.outer ?? newPiece(state.scope)
    state.piece.text += frame?.placeholder ?? placeholder
    state.isCommandStart = false
    state.at += 1
  }
  /**
   * Opens an arithmetic expression, where `<<` is a shift and never a heredoc.
   * @param opener - What opens it.
   * @param close - What closes it.
   */
  const openArith = (opener: string, close: string): void => {
    state.stack.push({ context: 'arith', close, depth: 0 })
    keep(opener)
  }
  /** Reads the bodies of the heredocs the line opened; a body with no closing line is left to be read as commands. */
  const readBodies = (): void => {
    for (const body of state.pending) {
      const lines: string[] = []
      const cursor = { at: state.at }
      const closes = (line: string): boolean => (body.isTabStripped ? line.replace(/^\t+/, '') : line) === body.delimiter
      while (cursor.at < source.length && !closes(lines.at(-1) ?? '\0')) {
        const end = source.indexOf('\n', cursor.at)
        lines.push(source.slice(cursor.at, end < 0 ? source.length : end))
        cursor.at = end < 0 ? source.length : end + 1
      }
      if (!closes(lines.at(-1) ?? '\0')) break
      // why: an unquoted body ignores a backslash-newline (Bash manual 3.6.6), which can join `$` and `(` into a substitution.
      const inner = body.isQuoted ? { pieces: [], rest: lines.slice(0, -1).join('\n') }
        : scan(lines.slice(0, -1).join('\n').replace(/\\\n/g, ''), true, body.owner.scope, state.ids)
      state.pieces.push(...inner.pieces)
      body.owner.bodies.push(lines.length > 1 ? `${inner.rest}\n${lines.at(-1)!}` : lines.at(-1)!)
      state.at = cursor.at
    }
    state.pending = []
  }
  while (state.at < source.length) {
    const char = source[state.at]!
    const rest = source.slice(state.at)
    const frame = state.stack.at(-1)
    const top = frame?.context
    const dollar = dollarOpener.exec(rest)
    if (rest.startsWith('\\\n')) {
      // why: a backslash-newline outside single quotes and quoted bodies is removed before anything else is read (Bash manual 3.1.2.1).
      state.at += 2
      continue
    }
    if (top === 'dq' || top === 'body' || top === 'arith') {
      if (dollar?.[1] === '((') openArith(dollar[0], '))')
      else if (dollar?.[1] === '[') openArith(dollar[0], ']')
      else if (dollar) openSpan('sub', dollar[0].length)
      else if (char === '\\') keep(source.slice(state.at, state.at + 2))
      else if (char === '`') openSpan('tick', 1)
      else if (top === 'dq' && char === '"') {
        state.stack.pop()
        keep(char)
      } else if (top === 'arith' && char === '(') {
        frame!.depth = (frame!.depth ?? 0) + 1
        keep(char)
      } else if (top === 'arith' && frame!.depth! > 0 && char === ')') {
        frame!.depth = frame!.depth! - 1
        keep(char)
      } else if (top === 'arith' && rest.startsWith(frame!.close!)) {
        state.stack.pop()
        keep(frame!.close!)
      } else {
        keep(char)
      }
      continue
    }
    if (char === ' ' || char === '\t') {
      state.piece.text += char
      state.at += 1
      continue
    }
    const reserved = state.isCommandStart ? reservedWord.exec(rest) : null
    const isWordStart = state.piece.text === '' || (/\s$/.test(state.piece.text) && !escapedSpace.test(state.piece.text))
    const operator = rest.startsWith('<<<') ? null : heredocOperator.exec(rest)
    const delimiter = operator ? readDelimiter(source, state.at + operator[0].length) : undefined
    if (reserved) {
      state.at += reserved[0].length
      const after = source.slice(state.at)
      if (/^(for|select)$/.test(reserved[1]!) && /^\s+[A-Za-z_]\w*\s+in(?=[\s;]|$)/.test(after)) {
        // why: a for or select list is data, a substitution in it still cut and judged; the command before it is cut off first, so only the list is.
        cut()
        state.piece.isData = true
      } else if (reserved[1] === '{') {
        // why: a group a pipe feeds runs in a subshell (Bash manual 3.2.3), so the commands it holds, the one the pipe joins included, do too.
        const isPiped = /(^|[^|])\|\s*$/.test(state.piece.text)
        if (!isPiped) cut()
        if (isPiped) state.scope = nest()
        if (isPiped) state.piece.scope = state.scope
        state.braces.push({ start: state.pieces.length, isNested: isPiped })
      } else if (reserved[1] === '}') {
        const brace = state.braces.pop()
        cut()
        if (brace?.isNested) state.scope = state.scope.slice(0, -1)
        if (brace?.isNested) state.piece.scope = state.scope
        // why: a group that feeds a pipe runs in a subshell too, which only the pipe after it shows.
        if (brace && !brace.isNested && /^\s*\|(?!\|)/.test(source.slice(state.at))) nestRead(state.pieces.slice(brace.start))
      } else if (reserved[1] === 'function') {
        // why: `function name` may omit `()` (Bash manual 3.3), so the name and its parentheses are skipped and the body's `{` is dropped.
        state.at += /^\s+[^\s(){};&|]+(?:\s*\(\s*\))?/.exec(after)?.[0].length ?? 0
      }
    } else if (rest.startsWith('<<<')) {
      keep('<<<')
    } else if (state.isCommandStart && /^\[\[(?=\s)/.test(rest)) {
      // why: a conditional expression's operands are no command; read as test's, a substitution in them is still cut and judged.
      state.piece.text += 'test'
      state.at += 2
      state.isCommandStart = false
    } else if (/^\]\](?=[\s;&|)]|$)/.test(rest)) {
      state.at += 2
    } else if (char === '#' && isWordStart) {
      const end = source.indexOf('\n', state.at)
      state.at = end < 0 ? source.length : end
    } else if (char === '\'') {
      const end = source.indexOf('\'', state.at + 1)
      keep(source.slice(state.at, end < 0 ? source.length : end + 1))
    } else if (char === '\\') {
      keep(source.slice(state.at, state.at + 2))
    } else if (char === '"') {
      state.stack.push({ context: 'dq' })
      keep(char)
    } else if (dollar?.[1] === '((' || (state.isCommandStart && rest.startsWith('(('))) {
      openArith(dollar?.[0] ?? '((', '))')
    } else if (dollar?.[1] === '[') {
      openArith(dollar[0], ']')
    } else if (operator && delimiter) {
      state.pending.push({ delimiter: delimiter.text, isQuoted: delimiter.isQuoted, isTabStripped: operator[1] === '-', owner: state.piece })
      keep(source.slice(state.at, state.at + operator[0].length + delimiter.width))
    } else if (dollar) {
      openSpan('sub', dollar[0].length)
    } else if (/^[<>](?:\\\n)*\(/.test(rest)) {
      // why: a process substitution runs its command as a substitution does, and leaves a path to that command's output in its place.
      openSpan('sub', /^[<>](?:\\\n)*\(/.exec(rest)![0].length, processPlaceholder)
    } else if (char === '`') {
      if (top === 'tick') closeSpan()
      else openSpan('tick', 1)
    } else if (char === '(') {
      state.stack.push({ context: 'paren' })
      state.scope = nest()
      cut()
      state.at += 1
    } else if (char === ')') {
      if (top === 'sub') closeSpan()
      else {
        if (top === 'paren') state.stack.pop()
        if (top === 'paren') state.scope = state.scope.slice(0, -1)
        cut()
        state.at += 1
      }
    } else if (rest.startsWith('&&') || rest.startsWith('||') || rest.startsWith('|&') || char === '|') {
      // why: `|&` pipes stderr too (Bash manual 3.2.3), so it joins its sides as `|` does.
      const operator = /^(&&|\|\||\|&|\|)/.exec(rest)![0]
      keep(operator)
      if (operator === '&&' || operator === '||') state.piece.listAt = state.piece.text.length
      state.isCommandStart = true
    } else if (char === '&' && (/[<>]$/.test(state.piece.text) || rest.startsWith('&>'))) {
      keep('&')
    } else if (char === '&' || char === ';') {
      // why: a background job runs in a subshell (Bash manual 3.2.4), so what it changes never reaches the commands after it.
      if (char === '&') nestRead([state.piece])
      cut()
      state.at += 1
    } else if (char === '\n') {
      // why: a newline after a pipe or a list operator continues the same command, as in Bash, so a pipe into a shell stays one command.
      if (/(\||&&)\s*$/.test(state.piece.text)) state.piece.text += ' '
      else cut()
      state.at += 1
      readBodies()
    } else {
      keep(char)
    }
  }
  if (isBody && state.stack.length === 1) return { pieces: state.pieces, rest: state.piece.text }
  // why: a span left open at the end still holds the commands around it, which are judged as they stand.
  const outers = state.stack.flatMap(open => open.outer && open.outer.text.trim() && !open.outer.isData ? [open.outer] : [])
  cut()
  state.pieces.push(...outers)
  return { pieces: state.pieces, rest: '' }
}

/**
 * Splits a command line the strict parse does not read into the commands it runs, for a judge that reads them one by one. A command
 * substitution or a backtick span becomes a command of its own and leaves a placeholder expansion in its outer command, so that command
 * is still judged with an operand it cannot read; a process substitution leaves a placeholder of its own, so a shell given it as its
 * script is known to run the output of a command. A subshell, a background `&`, `;` and a newline each end a command; `|`, `|&`, `&&`
 * and `||` join their sides. A command keeps the bodies of the heredocs it opens, a quoted one as data and an unquoted one with its
 * substitutions cut into commands of their own; a body with no closing line is read as commands. An arithmetic expression opens no
 * heredoc; a for list is data; a reserved word where a command starts is dropped; `[[ … ]]` reads as a `test` command; and an unquoted
 * `#` comment is skipped.
 * @param command - The raw Bash command.
 * @returns Each command in line order, with and without its heredoc bodies.
 */
export function splitLenient(command: string): Segment[] {
  return scan(command, false, [], { next: 0 }).pieces.map(piece => ({ text: piece.bodies.length ? `${piece.text}\n${piece.bodies.join('\n')}` : piece.text,
    line: piece.text, scope: piece.scope }))
    .filter(segment => segment.line.trim() !== '')
}
