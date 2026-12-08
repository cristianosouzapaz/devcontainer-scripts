import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { noFlow } from './builders'
import { declareFlow } from './helpers'
import { buildScope, createWorld, markSpawned, records, scopeFile } from './world'
import type { Graph, Options } from './world'

/** The phrase every records-guard refusal carries. */
export const recordsDeny = 'are written only by the mod'

// why: every one writes under the records through a command the walker reaches, behind any wrapper, assignment, substitution, subshell, line continuation, shell-fed script or cd into the records, so the refusal names the token that writes.
/** Writes under the records, each with the token its refusal must name. */
export const recordWrites = [
  [`rm ${records}/dd/1.json`, 'rm'],
  [`echo x > ${records}/spawn/3.json`, '>'],
  [`cp /tmp/x ${records}/mail/new/x.1.json`, 'cp'],
  [`cp -t ${records}/mail /tmp/x`, 'cp'],
  [`mv ${records}/dd/1.json /tmp/x`, 'mv'],
  [`ln -s /tmp/x ${records}/l`, 'ln'],
  [`dd if=/tmp/x of=${records}/x`, 'dd'],
  [`echo x 2> ${records}/x`, '2>'],
  [`echo x &> ${records}/x`, '&>'],
  [`echo x >| ${records}/x`, '>|'],
  [`cat <> ${records}/x`, '<>'],
  [`exec 3> ${records}/x`, '3>'],
  [`env rm ${records}/x`, 'rm'],
  [`command rm ${records}/x`, 'rm'],
  [`builtin command rm ${records}/x`, 'rm'],
  [`exec rm ${records}/x`, 'rm'],
  [`nice -n 5 rm ${records}/x`, 'rm'],
  [`nohup rm ${records}/x`, 'rm'],
  [`timeout 5 rm ${records}/x`, 'rm'],
  [`time rm ${records}/x`, 'rm'],
  [`sudo -u root rm ${records}/x`, 'rm'],
  [`doas rm ${records}/x`, 'rm'],
  [`echo x | tee -a ${records}/x`, 'tee'],
  [`cp --target-directory=${records}/ /tmp/x`, 'cp'],
  [`rsync -a /tmp/y ${records}/x`, 'rsync'],
  [`rsync -t src/ ${records}/`, 'rsync'],
  [`cat > /tmp/x <<'EOF'\nfoo\nEOF\nrm ${records}/x\nEOF`, 'rm'],
  [`cat > /tmp/x <<-'EOF'\nfoo\n\tEOF\nrm ${records}/x`, 'rm'],
  [`cd ${records} && rm mail/x`, 'rm'],
  [`pushd ${records} && rm mail/x`, 'rm'],
  [`cd ${records}/ok && printf '{}' > abc.json`, '>'],
  [`if true; then rm ${records}/x; fi`, 'rm'],
  [`( rm ${records}/x )`, 'rm'],
  [`{ rm ${records}/x; }`, 'rm'],
  [`echo $(rm ${records}/x)`, 'rm'],
  [`echo \`rm ${records}/x\``, 'rm'],
  [`cat <(rm ${records}/x)`, 'rm'],
  [`echo x > >(tee ${records}/x)`, 'tee'],
  [`ls & rm ${records}/x`, 'rm'],
  [`bash <<'EOF'\nrm ${records}/x\nEOF`, 'rm'],
  [`sh <<< "rm ${records}/x"`, 'rm'],
  [`rm \\\n${records}/x`, 'rm'],
] as const

// why: each line names the records and holds a construct outside the parsed subset or a command outside the closed table, so it is refused as unanalysed, naming its earliest construct.
/** Records lines refused as unanalysed, each with the earliest construct its refusal must name. */
export const unmodelled = [
  [`d=${records}; rm -rf "$d/mail"`, '$d'],
  [`rm ${records}/mail/*`, `${records}/mail/*`],
  [`find ${records} -name x -exec rm {} ;`, 'find -exec'],
  [`find ${records} -name x -delete`, 'find -delete'],
  [`ls ${records} | xargs rm`, 'xargs'],
  [`for f in ${records}/*; do rm "$f"; done`, '$f'],
  [`echo 'rm ${records}/x' | bash`, 'bash'],
  [`echo 'rm ${records}/x' |\nbash`, 'bash'],
  [`eval "rm ${records}/x"`, 'eval'],
  [`python3 -c "open('${records}/x','w').write('')"`, '-c'],
  [`python3 - <<'EOF'\nopen('${records}/x','w').write('')\nEOF`, '<<'],
  [`herdr pane send-text w1:p2 'rm ${records}/x'`, 'herdr'],
  [`stdbuf -oL rm ${records}/x`, 'stdbuf'],
  [`busybox rm ${records}/x`, 'busybox'],
  [`perl -I${records}/lib /tmp/s.pl`, 'perl'],
  [`rsync -a src/ ${records}/ --exclude '*.tmp'`, 'rsync --exclude'],
  [`install src ${records}/x -m 644`, 'install -m'],
  [`rsync --remove-source-files ${records}/x /tmp/`, 'rsync --remove-source-files'],
  [`su -c "rm ${records}/x"`, 'su'],
  [`sh -c 'rm "$1"' _ ${records}/x`, '-c'],
  [`python3 -c 'import sys; open(sys.argv[1],"w")' ${records}/x`, '-c'],
  [`awk '{print > "${records}/x"}' /dev/null`, 'awk'],
  [`perl -pi -e s/a/b/ ${records}/x`, '-e'],
  [`sed -i s/a/b/ ${records}/x`, 'sed -i'],
  [`X+=1 rm ${records}/x`, 'X+='],
  [`tree ${records}`, 'tree'],
] as const

// why: a table entry that admitted any of these forms would let a command run a program or write outside the paths its entry models.
/** Records lines whose command uses a form outside the table, one that runs a program or writes elsewhere. */
export const entryPins = [
  [`git -c diff.external='rm ${records}/x' diff`, 'git -c'],
  [`git config core.fsmonitor 'rm ${records}/x'`, 'git config'],
  [`sed 's/^/rm /ge' ${records}/x`, 'sed s/^/rm /ge'],
  [`sed '$!e rm ${records}/y' /tmp/f`, `sed $!e rm ${records}/y`],
  [`sed -e '1e rm ${records}/x' -e p /tmp/f`, `sed 1e rm ${records}/x`],
  [`rsync -a --backup-dir=${records}/b /tmp/x /tmp/y`, 'rsync --backup-dir'],
  [`rsync -a --temp-dir=${records}/t /tmp/x /tmp/y`, 'rsync --temp-dir'],
  [`rsync -a --partial-dir=${records}/p /tmp/x /tmp/y`, 'rsync --partial-dir'],
  [`LESSOPEN='|rm ${records}/x %s' less /tmp/f`, 'LESSOPEN='],
] as const

// why: sed's w flag writes a file even with no space before the path, and sort's -o writes one in every spelling, so the table must read each.
/** Records lines that write through sed's w flag or sort's -o, each with the form its refusal must name. */
export const newEntryRefusals = [
  [`sed 's/x/y/w${records}/x' /tmp/f`, `sed s/x/y/w${records}/x`],
  [`sort -o${records}/x /tmp/f`, `sort -o${records}/x`],
  [`sort -uo ${records}/x /tmp/f`, 'sort -uo'],
  [`sort --out=${records}/x /tmp/f`, `sort --out=${records}/x`],
] as const

// why: sort's --compress-program names a program sort runs, and git mv and git rm write paths git's entry does not model.
/** Records lines whose command uses a form outside the table: a program sort runs, or a path git mv or git rm writes. */
export const lastEntryPins = [
  [`sort --compress-program='rm ${records}/x' /tmp/f`, `sort --compress-program=rm ${records}/x`],
  [`git mv a ${records}/x`, 'git mv'],
  [`git rm ${records}/x`, 'git rm'],
] as const

// why: gh has no destination model for a download, a clone or an output file, sort writes its temporary files where -T says, and git config edit opens an editor.
/** Records lines that write where the table models no destination, each with the form its refusal must name. */
export const lastEntryRefusals = [
  [`gh run download 1 -D ${records}/x`, 'gh run download'],
  [`gh release download v1 -O ${records}/x`, 'gh release download'],
  [`gh repo clone o/r ${records}/x`, 'gh repo clone'],
  [`sort -T ${records}/t /tmp/f`, 'sort -T'],
  [`sort --temporary-directory=${records}/t /tmp/f`, `sort --temporary-directory=${records}/t`],
  [`git config edit # ${records}`, 'git config'],
] as const

/**
 * Builds a repository whose unit branch `feat` starts at the default branch, with the git alias `pu` for push.
 * @returns The history.
 */
const graph = (): Graph => ({ commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a' }, aliases: { pu: 'push' } })

/**
 * Escapes text for a regular expression.
 * @param text - The text.
 * @returns The pattern that matches it literally.
 */
const escapePattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Asserts a records refusal as unanalysed: it names exactly the construct, after one of the verbs the refusals use, names no other
 * construct of the records lists, says a write cannot be ruled out, and never claims one was found.
 * @param deny - The refusal.
 * @param construct - The construct it must name.
 */
export function expectUnanalysed(deny: string, construct: string): void {
  const names = (named: string): RegExp => new RegExp(`(contains|holds|through|runs|uses) ${escapePattern(`\`${named}\``)}`)
  expect(deny).toContain(recordsDeny)
  expect(deny).toMatch(names(construct))
  for (const [, other] of [...unmodelled, ...entryPins, ...newEntryRefusals, ...lastEntryPins, ...lastEntryRefusals]) {
    if (other !== construct) expect(deny).not.toMatch(names(other))
  }
  expect(deny).toContain('cannot be ruled out')
  expect(deny).not.toMatch(/\bfound\b|writes there/)
}

/**
 * Arranges a unit session on `feat` for issue 3 with the Fix flow declared, delegated by the coordinator `coord` unless told otherwise.
 * @param $ - The engine.
 * @param on - The hook registrar.
 * @param options - Further world options.
 * @param isDelegated - Whether a scope delegates issue 3.
 */
export async function arrangeUnit($: Engine, on: Parameters<typeof createWorld>[0], options: Options = {}, isDelegated = true): Promise<void> {
  const world = createWorld(on, { branch: 'feat', graph: graph() }, { session: noFlow, ...options })
  markSpawned(world, [3])
  if (isDelegated) world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'fix', [3])
}
