import { expect } from 'claude-code/testing'

import { arrangeUnit } from '../support/bash-guards'
import { test } from '../support/kit'

// why: the closed list's denies reached behind the wrappers, git's global options, an alias, a runner and a line the parser does not read; the runner rows were regression pins from the reviews of 34a8b202 and 3b36ab23.
const delegatedWrites = [
  'git -C x push', 'env git push', 'command git push', 'exec git push', 'nice git push', 'nohup git push', 'timeout 5 git push', 'time git push', 'sudo git push',
  '/usr/bin/git push', 'git --no-pager -c color.ui=never merge main', 'git branch -D other', 'git pu', 'echo $(git push)', 'xargs git push', 'find . -exec git push ;',
  'bash -c \'git push\'', 'printf \'git push\' | bash -s', 'gh api graphql -F query=@q.graphql', 'gh api graphql -f query=\'query{viewer{login}}\' -F query=@q.graphql',
  'gh api graphql --input q.json', 'gh api graphql -f query="$Q"', 'gh api graphql -f query=\'mutation{deleteRef(input:{}){clientMutationId}}\'',
  'stdbuf -oL git push', 'flock /tmp/l git push', 'X+=1 git push', 'env A.B=c git push', 'builtin command git push', 'echo \'git push\' |\nbash',
  'watch \'git push\'', 'printf \'git push\' | sh /dev/stdin', 'git submodule foreach git push', 'git bisect run git push',
] as const

for (const command of delegatedWrites) {
  // contract: a delegated unit's command on the closed list is refused behind git's global options, wrappers, a full path, an alias, a runner or a line the parser does not read
  test(`a delegated unit's ${JSON.stringify(command)} is refused`, async ($, on) => {
    await arrangeUnit($, on)
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toContain('refused before it runs')
  })
}
