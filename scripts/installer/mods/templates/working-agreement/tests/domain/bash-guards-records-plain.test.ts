import { expect } from 'claude-code/testing'

import { recordWrites, recordsDeny } from '../support/bash-guards'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld, records } from '../support/world'

// why: each of these only reads the records, or writes outside them while naming them: every command is in the table, cp, dd, ln and rsync only read their records operand, and grep's pattern is no command; the raw-line guard refused most, and 3b36ab23 refused the grep rows.
const recordReads = [
  `jq 'select(.at > 5)' ${records}/log/*`,
  `grep -E '^> ' ${records}/log/a.jsonl`,
  `ls ${records}/dd/`,
  `ls ${records}; rm -rf /tmp/x`,
  `ls ${records} >/dev/null`,
  `ls ${records} 2>/dev/null`,
  `jq . ${records}/dd/1.json > /tmp/out.json`,
  `cat > /tmp/x <<'EOF'\nsee ${records}/mail\nEOF`,
  `cp ${records}/dd/1.json /tmp/x`,
  `dd if=${records}/dd/1.json of=/tmp/x`,
  `ln -s ${records}/dd/1.json /tmp/l`,
  `grep git ${records}/x`,
  `grep -l sudo ${records}/mail/a.json`,
  `ls ${records} | grep env`,
  `rsync -a ${records}/x /tmp/y`,
  `sed -n 1,5p ${records}/x`,
  `sed 's/a/b/g' ${records}/x`,
  `sort -t, -k2 ${records}/x`,
  `cd ${records}; echo $(true)`,
]

// why: a quoted `->` or `>` inside a string argument is never a redirection; the base, which read `>` anywhere in the raw line, refused every one.
const quotedArrows = [
  `grep -- '->' ${records}/x`,
  `cat ${records}/x | sed 's/a/->/'`,
  `grep -- 'a > b' ${records}/x`,
  `cat ${records}/x | sed 's/a/>/'`,
]

for (const command of recordReads) {
  // contract: a command that only reads the records, or writes elsewhere, passes the records guard
  test(`the records guard lets ${JSON.stringify(command)} run`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

for (const command of quotedArrows) {
  // contract: a quoted `->` or `>` in a string argument is no redirection, so the records guard lets the read run; fails on base 038a3f7e, which refused it as a write
  test(`the records guard lets ${JSON.stringify(command)} run, reading its quoted arrow as text`, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBeUndefined()
  })
}

// contract: inline code holding a quoted `->` on a line that names the records is refused as unanalysed inline code only, never as a write; fails on base 038a3f7e, which refused it as a write without naming inline code
test('the records guard refuses python3 -c printing a quoted arrow beside a records path as unanalysed inline code, not as a write', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow })
  const deny = (await $.tool.call({ tool: 'Bash', command: `python3 -c "print(a, '->', b)" ${records}/x` })).deny ?? ''
  expect(deny).toContain(recordsDeny)
  expect(deny).toContain('runs inline code through `-c`, which the guard does not analyse')
  expect(deny).toContain('cannot be ruled out')
  expect(deny).not.toContain('writes there')
})

for (const [command, token] of recordWrites.slice(0, 12)) {
  // contract: a write under the records is refused, naming exactly the token that writes and no other cause
  test(`the records guard refuses ${JSON.stringify(command)}, naming \`${token}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    const deny = (await $.tool.call({ tool: 'Bash', command })).deny ?? ''
    expect(deny).toContain(recordsDeny)
    expect(deny).toContain(`This command writes there through \`${token}\`.`)
    for (const [, other] of recordWrites) {
      if (other !== token) expect(deny).not.toContain(`through \`${other}\``)
    }
    expect(deny).not.toContain('cannot be ruled out')
  })
}
