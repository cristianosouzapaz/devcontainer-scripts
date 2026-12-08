import { entryPins, expectUnanalysed, unmodelled } from '../support/bash-guards'
import { noFlow } from '../support/builders'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

for (const [command, construct] of unmodelled) {
  // contract: a line that names the records and holds a construct outside the parsed subset or a command outside the closed table is refused, naming exactly its earliest construct and no other, and saying a write cannot be ruled out, never that one was found
  test(`the records guard refuses ${JSON.stringify(command)} as unanalysed, naming \`${construct}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expectUnanalysed((await $.tool.call({ tool: 'Bash', command })).deny ?? '', construct)
  })
}

for (const [command, construct] of entryPins) {
  // contract: regression pin: refused at base 038a3f7e and allowed at 67db77f8, a records line whose command uses a form outside the table's admission rule is refused as unanalysed, naming that form
  test(`the records guard refuses ${JSON.stringify(command)} as a form outside the table, naming \`${construct}\``, async ($, on) => {
    createWorld(on, { branch: 'feat' }, { session: noFlow })
    expectUnanalysed((await $.tool.call({ tool: 'Bash', command })).deny ?? '', construct)
  })
}
