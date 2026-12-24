import type { Checkout, Graph } from './world'

/**
 * A git command the mod runs (after `git`), with what git answers in the fixture's repository; commit ids and file contents
 * are the fixture's names, which a real repository maps to its own ids. A non-zero exit is compared on its code alone.
 */
interface GitCheck {
  command: string; exitCode: number; stdout: string
  stdin?: string; dirty?: Record<string, string>; staged?: Record<string, string>; label?: string
}

/** Revisions (including WORKTREE), their dirty overlay, and whether git gives them the same tree. */
interface TreeCheck { commits: [string, string]; isSame: boolean; dirty?: Record<string, string> }

/**
 * Divergent, merged, squashed and disconnected history for comparing the model with git.
 * Blob ids are aliases; unless `blobs` supplies exact bytes, their content is the alias plus a newline.
 */
export const conformanceGraph: Graph = {
  commits: {
    m1: { parents: [], files: { 'src/a.ts': 'a0' } },
    f1: { parents: ['m1'], files: { 'src/a.ts': 'a1' } },
    f2: { parents: ['f1'], files: { 'src/a.ts': 'a2' } },
    o1: { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/b.ts': 'b1' } },
    s1: { parents: ['m1'], files: { 'src/a.ts': 'a1' } },
    g1: { parents: ['m1', 'f1'], files: { 'src/a.ts': 'a1' } },
    m2: { parents: ['m1'], files: { 'src/a.ts': 'a0', 'src/m.ts': 'm2' } },
    island: { parents: [], files: {} },
    cfg: { parents: ['m2'], files: { 'src/a.ts': 'a0', 'src/m.ts': 'm2', '.claude/working-agreement.json': 'config', '.gitignore': 'ignores' } },
  },
  refs: { main: 'm2', 'origin/main': 'm2', 'origin/master': 'm1', feat: 'f2', other: 'o1', config: 'cfg', solo: 'o1', lost: 'o1', exp: 'o1', hc: 'f2', late: 'f2', dis: 'f2' },
  symrefs: { 'refs/remotes/origin/HEAD': 'refs/remotes/origin/main', 'refs/remotes/origin/alias': 'refs/remotes/origin/master',
    'refs/remotes/origin/dangling': 'refs/remotes/origin/gone' },
  blobs: { config: '{"always":[["./check"]]}', ignores: 'cache/\n' },
  upstreams: { main: 'origin/main', feat: 'origin/main', other: 'main', lost: 'origin/gone' },
  created: { other: 'main', exp: 'HEAD', hc: 'HEAD', late: 'HEAD', dis: 'HEAD' },
  createdAt: { exp: 946684860, hc: 946685100, late: 946685160, dis: 946685400 },
  // why: `git worktree add` writes the two oldest entries of each new worktree's HEAD reflog, a detached one only the first; headSwitches writes the rest.
  headMoves: {
    '/linked': [
      { at: 946685460, to: 'f2', subject: 'checkout: moving from dis to feat' }, { at: 946685400, to: 'f2', subject: 'checkout: moving from feat to dis' },
      { at: 946685340, to: 'f2', subject: 'checkout: moving from late to feat' }, { at: 946685280, to: 'f2', subject: 'checkout: moving from other to late' },
      { at: 946685220, to: 'o1', subject: 'checkout: moving from hc to other' }, { at: 946685100, to: 'f2', subject: 'checkout: moving from feat to hc' },
      { at: 946685040, to: 'f2', subject: 'checkout: moving from exp to feat' }, { at: 946684980, to: 'o1', subject: 'checkout: moving from feat to exp' },
      { at: 946684800, to: 'f2', subject: 'reset: moving to HEAD' }, { at: 946684800, to: 'f2', subject: '' },
    ],
    '/config': [
      { at: 946685460, to: 'cfg', subject: 'checkout: moving from dis to config' }, { at: 946685400, to: 'f2', subject: 'checkout: moving from config to dis' },
      { at: 946684800, to: 'cfg', subject: 'reset: moving to HEAD' }, { at: 946684800, to: 'cfg', subject: '' },
    ],
    '/detached': [{ at: 946684800, to: 'o1', subject: '' }],
  },
  trees: { 'config-tree': { 'src/a.ts': 'a0', 'src/m.ts': 'm2', '.claude/working-agreement.json': 'config', '.gitignore': 'ignores' } },
}

/**
 * The git commands the real-git harness runs once the worktrees exist, in order, each dated in epoch seconds, which `conformanceGraph`'s
 * creation dates and HEAD reflogs record: `hc` is made by `git switch -c` on feat; `exp` by `git switch -c` in a worktree since removed,
 * so only a later checkout onto it survives; `late` by `git branch late HEAD` on hc, checked out later from other; and `dis` is checked
 * out in two worktrees in the second it was made.
 */
export const headSwitches: { worktree: string; args: string[]; at: number }[] = [
  { worktree: '/repo', args: ['worktree', 'add', '/gone', 'other'], at: 946684830 },
  { worktree: '/gone', args: ['switch', '-c', 'exp'], at: 946684860 },
  { worktree: '/repo', args: ['worktree', 'remove', '--force', '/gone'], at: 946684890 },
  { worktree: '/linked', args: ['switch', 'exp'], at: 946684980 },
  { worktree: '/linked', args: ['switch', 'feat'], at: 946685040 },
  { worktree: '/linked', args: ['switch', '-c', 'hc'], at: 946685100 },
  { worktree: '/linked', args: ['branch', 'late', 'HEAD'], at: 946685160 },
  { worktree: '/linked', args: ['switch', 'other'], at: 946685220 },
  { worktree: '/linked', args: ['switch', 'late'], at: 946685280 },
  { worktree: '/linked', args: ['switch', 'feat'], at: 946685340 },
  { worktree: '/linked', args: ['switch', '-c', 'dis'], at: 946685400 },
  { worktree: '/linked', args: ['switch', 'feat'], at: 946685460 },
  { worktree: '/config', args: ['switch', 'dis'], at: 946685400 },
  { worktree: '/config', args: ['switch', 'config'], at: 946685460 },
]

/** Real linked and detached worktrees built by the Bats harness. */
export const conformanceCheckout: Checkout = {
  branch: 'main', graph: conformanceGraph,
  worktrees: { '/repo': { branch: 'main' }, '/config': { branch: 'config' }, '/detached': { branch: 'HEAD', head: 'o1' }, '/linked': { branch: 'feat' } },
}

/** The git commands the mod runs, with git's answers in `conformanceGraph`'s repository. */
export const gitChecks: GitCheck[] = [
  { command: 'merge-base m1 island', exitCode: 1, stdout: '' },
  { command: 'merge-base m1 missing', exitCode: 128, stdout: '' },
  { command: 'merge-base origin/main refs/heads/feat', exitCode: 0, stdout: 'm1' },
  { command: 'merge-base g1 f2', exitCode: 0, stdout: 'f1' },
  { command: 'merge-base --is-ancestor m1 f2', exitCode: 0, stdout: '' },
  { command: 'merge-base --is-ancestor f1 o1', exitCode: 1, stdout: '' },
  { command: 'rev-parse --verify --quiet refs/heads/feat', exitCode: 0, stdout: 'f2' },
  { command: 'rev-parse --verify --quiet missing', exitCode: 1, stdout: '' },
  { command: 'rev-parse -q --verify --end-of-options refs/heads/feat^{commit}', exitCode: 0, stdout: 'f2' },
  { command: 'rev-parse -q --verify --end-of-options missing^{commit}', exitCode: 1, stdout: '' },
  { command: 'merge-base --is-ancestor missing f2', exitCode: 128, stdout: '' },
  { command: 'rev-parse HEAD', exitCode: 0, stdout: 'm2' },
  { command: 'worktree list --porcelain', exitCode: 0, stdout: 'worktree /repo\nHEAD m2\nbranch refs/heads/main\n\n'
    + 'worktree /config\nHEAD cfg\nbranch refs/heads/config\n\nworktree /detached\nHEAD o1\ndetached\n\n'
    + 'worktree /linked\nHEAD f2\nbranch refs/heads/feat' },
  { command: '-C /repo rev-parse --path-format=absolute --git-path index --show-object-format', exitCode: 0, stdout: '/repo.git/index\nsha1' },
  { command: '-C /repo status --porcelain=v2 -z --untracked-files=all', exitCode: 0, stdout: '' },
  { command: 'rev-list --count m1..f2', exitCode: 0, stdout: '2' },
  { command: 'rev-list --count origin/HEAD..f2', exitCode: 0, stdout: '2' },
  { command: 'rev-list --count m1..o1', exitCode: 0, stdout: '1' },
  { command: 'rev-list --count f1..m2', exitCode: 0, stdout: '1' },
  { command: 'rev-list --count f2..g1', exitCode: 0, stdout: '1' },
  { command: 'rev-list --count f2', exitCode: 0, stdout: '3' },
  { command: 'symbolic-ref --short -q HEAD', exitCode: 0, stdout: 'main' },
  { command: '-C /detached symbolic-ref --short -q HEAD', exitCode: 1, stdout: '' },
  { command: '-C /linked symbolic-ref -q HEAD', exitCode: 0, stdout: 'refs/heads/feat' },
  { command: '-C /detached symbolic-ref -q HEAD', exitCode: 1, stdout: '' },
  { command: '-C /config check-ignore -- /config/cache/a.ts', exitCode: 0, stdout: '/config/cache/a.ts' },
  { command: '-C /config check-ignore -- /config/src/a.ts', exitCode: 1, stdout: '' },
  { command: 'for-each-ref --format=%(refname) %(objectname)', exitCode: 0,
    stdout: 'refs/heads/config cfg\nrefs/heads/dis f2\nrefs/heads/exp o1\nrefs/heads/feat f2\nrefs/heads/hc f2\nrefs/heads/late f2\nrefs/heads/lost o1\nrefs/heads/main m2\n'
      + 'refs/heads/other o1\nrefs/heads/solo o1\nrefs/remotes/origin/HEAD m2\n'
      + 'refs/remotes/origin/alias m1\nrefs/remotes/origin/main m2\nrefs/remotes/origin/master m1' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/feat', exitCode: 0, stdout: 'refs/heads/feat f2' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/missing', exitCode: 0, stdout: '' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/heads/fe', label: 'a name prefix is no match', exitCode: 0, stdout: '' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/HEAD', exitCode: 0, stdout: 'refs/remotes/origin/HEAD m2 refs/remotes/origin/main' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/alias', label: 'symbolic to master', exitCode: 0,
    stdout: 'refs/remotes/origin/alias m1 refs/remotes/origin/master' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin/dangling', label: 'dangling', exitCode: 0, stdout: '' },
  { command: 'for-each-ref --format=%(refname) %(objectname) %(symref) refs/remotes/origin', label: 'the refs below a slash', exitCode: 0,
    stdout: 'refs/remotes/origin/HEAD m2 refs/remotes/origin/main\nrefs/remotes/origin/alias m1 refs/remotes/origin/master\nrefs/remotes/origin/main m2 \nrefs/remotes/origin/master m1' },
  { command: 'symbolic-ref -q refs/remotes/origin/HEAD', exitCode: 0, stdout: 'refs/remotes/origin/main' },
  { command: 'symbolic-ref -q refs/remotes/origin/alias', exitCode: 0, stdout: 'refs/remotes/origin/master' },
  { command: 'symbolic-ref -q refs/remotes/origin/dangling', label: 'dangling', exitCode: 0, stdout: 'refs/remotes/origin/gone' },
  { command: 'symbolic-ref -q refs/remotes/origin/main', label: 'plain', exitCode: 1, stdout: '' },
  { command: 'symbolic-ref -q refs/remotes/origin/absent', label: 'absent', exitCode: 1, stdout: '' },
  { command: 'for-each-ref --format=%(refname) %(upstream) refs/heads/main', exitCode: 0, stdout: 'refs/heads/main refs/remotes/origin/main' },
  { command: 'for-each-ref --format=%(refname) %(upstream) refs/heads/other', label: 'local upstream', exitCode: 0, stdout: 'refs/heads/other refs/heads/main' },
  // why: a branch named config would collide with the /config worktree path the harness maps.
  { command: 'for-each-ref --format=%(refname) %(upstream) refs/heads/lost', label: 'gone upstream', exitCode: 0, stdout: 'refs/heads/lost refs/remotes/origin/gone' },
  { command: 'for-each-ref --format=%(refname) %(upstream) refs/heads/solo', label: 'no upstream', exitCode: 0, stdout: 'refs/heads/solo' },
  { command: 'for-each-ref --format=%(refname) %(upstream) refs/heads/missing', exitCode: 0, stdout: '' },
  { command: 'rev-parse --symbolic-full-name HEAD', exitCode: 0, stdout: 'refs/heads/main' },
  { command: '-C /detached rev-parse --symbolic-full-name HEAD', exitCode: 0, stdout: 'HEAD' },
  { command: 'rev-parse --verify -q HEAD', exitCode: 0, stdout: 'm2' },
  { command: '-C /detached rev-parse --verify -q HEAD', exitCode: 0, stdout: 'o1' },
  { command: 'rev-list --count f2 --not m1 --ignore-missing f1', exitCode: 0, stdout: '1' },
  { command: 'rev-list --count f2 --not m1 --ignore-missing 0000000000000000000000000000000000000001', label: 'a head git lacks', exitCode: 0, stdout: '2' },
  { command: 'rev-list --count f2 --not missing --ignore-missing f1', label: 'a base git lacks before the flag', exitCode: 128, stdout: '' },
  { command: 'rev-list f2 o1 --not m2', exitCode: 0, stdout: 'o1\nf2\nf1' },
  { command: 'rev-list --min-age=946684801 f2 o1 --not m2', exitCode: 0, stdout: 'f1' },
  { command: 'rev-list --min-age=946684803 f2 o1 --not m2', exitCode: 0, stdout: 'o1\nf2\nf1' },
  { command: 'rev-list --count f2 --not m2 o1', exitCode: 0, stdout: '2' },
  { command: 'rev-list --first-parent --parents f2 --not o1', exitCode: 0, stdout: 'f2 f1\nf1 m1' },
  { command: 'log --topo-order --format=%T f2 --not m1', exitCode: 0, stdout: 'tree:src/a.ts=a2\ntree:src/a.ts=a1' },
  { command: 'log --first-parent --format=%H%x09%P%x09%s g1 --', label: 'a whole chain, a merge with both parents', exitCode: 0, stdout: 'g1\tm1 f1\tg1\nm1\t\tm1' },
  { command: 'log --first-parent --format=%H%x09%P%x09%s f2 --not o1 --', label: 'a chain cut at what another reaches', exitCode: 0, stdout: 'f2\tf1\tf2\nf1\tm1\tf1' },
  { command: 'rev-list --first-parent --parents g1 --not o1', exitCode: 0, stdout: 'g1 m1 f1' },
  { command: 'rev-list --first-parent --parents m1 --not f2', exitCode: 0, stdout: '' },
  { command: 'rev-list --first-parent --parents island --not f2', exitCode: 0, stdout: 'island' },
  { command: 'rev-list --first-parent --parents missing --not f2', exitCode: 128, stdout: '' },
  { command: 'rev-parse --verify --quiet refs/remotes/origin/main', exitCode: 0, stdout: 'm2' },
  { command: 'log --walk-reflogs --format=%gs refs/heads/other --', exitCode: 0, stdout: 'branch: Created from main' },
  { command: 'log --walk-reflogs --format=%gs refs/heads/feat --', exitCode: 0, stdout: '' },
  { command: 'log --walk-reflogs --format=%gs refs/heads/missing --', exitCode: 128, stdout: '' },
  { command: 'log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs refs/heads/hc --', exitCode: 0, stdout: 'hc@{946685100}\tf2\tbranch: Created from HEAD' },
  { command: 'log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs refs/heads/exp --', exitCode: 0, stdout: 'exp@{946684860}\to1\tbranch: Created from HEAD' },
  { command: 'log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs refs/heads/late --', exitCode: 0, stdout: 'late@{946685160}\tf2\tbranch: Created from HEAD' },
  { command: 'log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs refs/heads/dis --', exitCode: 0, stdout: 'dis@{946685400}\tf2\tbranch: Created from HEAD' },
  { command: 'log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs refs/heads/missing --', exitCode: 128, stdout: '' },
  { command: '-C /linked log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs HEAD --', exitCode: 0, stdout: [
    'HEAD@{946685460}\tf2\tcheckout: moving from dis to feat', 'HEAD@{946685400}\tf2\tcheckout: moving from feat to dis',
    'HEAD@{946685340}\tf2\tcheckout: moving from late to feat', 'HEAD@{946685280}\tf2\tcheckout: moving from other to late',
    'HEAD@{946685220}\to1\tcheckout: moving from hc to other', 'HEAD@{946685100}\tf2\tcheckout: moving from feat to hc',
    'HEAD@{946685040}\tf2\tcheckout: moving from exp to feat', 'HEAD@{946684980}\to1\tcheckout: moving from feat to exp',
    'HEAD@{946684800}\tf2\treset: moving to HEAD', 'HEAD@{946684800}\tf2'].join('\n') },
  { command: '-C /config log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs HEAD --', exitCode: 0, stdout: [
    'HEAD@{946685460}\tcfg\tcheckout: moving from dis to config', 'HEAD@{946685400}\tf2\tcheckout: moving from config to dis',
    'HEAD@{946684800}\tcfg\treset: moving to HEAD', 'HEAD@{946684800}\tcfg'].join('\n') },
  { command: '-C /detached log --walk-reflogs --date=unix --format=%gd%x09%H%x09%gs HEAD --', exitCode: 0, stdout: 'HEAD@{946684800}\to1' },
  { command: 'log --walk-reflogs --format=%H%x09%gs refs/heads/other --', exitCode: 0, stdout: 'o1\tbranch: Created from main' },
  { command: 'log --walk-reflogs --format=%H%x09%gs refs/heads/feat --', exitCode: 0, stdout: 'f2' },
  { command: 'log --walk-reflogs --format=%H%x09%gs refs/heads/missing --', exitCode: 128, stdout: '' },
  { command: 'show-ref --verify --quiet refs/heads/other', exitCode: 0, stdout: '' },
  { command: 'show-ref --verify --quiet refs/heads/origin/main', exitCode: 1, stdout: '' },
  { command: 'show-ref --verify --quiet refs/heads/f1', exitCode: 1, stdout: '' },
  { command: 'for-each-ref --contains f1 --format=%(refname) refs/heads refs/retired', exitCode: 0,
    stdout: 'refs/heads/dis\nrefs/heads/feat\nrefs/heads/hc\nrefs/heads/late' },
  { command: 'for-each-ref --contains island --format=%(refname) refs/heads refs/retired', label: 'held by no ref', exitCode: 0, stdout: '' },
  { command: 'for-each-ref --contains missing --format=%(refname) refs/heads refs/retired', label: 'unknown commit', exitCode: 129, stdout: '' },
  { command: 'remote', exitCode: 0, stdout: 'origin' },
  { command: 'rev-parse --show-toplevel', exitCode: 0, stdout: '/repo' },
  { command: 'branch -d missing', exitCode: 1, stdout: '' },
  { command: '-C /outside rev-parse --show-toplevel', exitCode: 128, stdout: '' },
  { command: '-C /linked rev-parse --path-format=absolute --git-common-dir --show-toplevel', exitCode: 0, stdout: '/repo.git\n/linked' },
  { command: '-C /outside rev-parse --path-format=absolute --git-common-dir --show-toplevel', exitCode: 128, stdout: '' },
  { command: 'rev-parse --path-format=absolute --git-common-dir', exitCode: 0, stdout: '/repo.git' },
  { command: 'rev-parse --path-format=absolute --git-dir --git-common-dir', exitCode: 0, stdout: '/repo.git\n/repo.git' },
  { command: '-C /linked rev-parse --path-format=absolute --git-dir --git-common-dir', exitCode: 0, stdout: '/repo.git/worktrees/linked\n/repo.git' },
  { command: 'hash-object --stdin', stdin: 'hello', exitCode: 0, stdout: 'b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0' },
  { command: 'hash-object --stdin', stdin: 'é\n', label: 'UTF-8 bytes', exitCode: 0, stdout: 'c6003325155f475bd7c87731607525dce73be9cf' },
  { command: 'cat-file blob cfg:.claude/working-agreement.json', exitCode: 0, stdout: '{"always":[["./check"]]}' },
  { command: 'cat-file blob m1:.claude/working-agreement.json', exitCode: 128, stdout: '' },
  { command: 'cat-file blob 576f0740b7d016020966b9b151be1cf68dc96342', label: 'the config blob by id', exitCode: 0, stdout: '{"always":[["./check"]]}' },
  { command: 'cat-file blob missing', exitCode: 128, stdout: '' },
  { command: 'cat-file --batch-check', stdin: '0000000000000000000000000000000000000001\n', label: 'a blob the repository lacks', exitCode: 0, stdout: '0000000000000000000000000000000000000001 missing' },
  { command: 'cat-file --batch-check', stdin: 'f2\n', label: 'a commit the repository holds', exitCode: 0, stdout: 'f2 commit 163' },
  { command: 'cat-file --batch-check', stdin: 'g1\n', label: 'a merge commit the repository holds', exitCode: 0, stdout: 'g1 commit 211' },
  { command: 'cat-file --batch-check', stdin: 'm1\n', label: 'a root commit the repository holds', exitCode: 0, stdout: 'm1 commit 115' },
  { command: 'merge-base --is-ancestor 0000000000000000000000000000000000000001 f2', label: 'a commit the repository lacks', exitCode: 128, stdout: '' },
  { command: 'rev-parse --is-shallow-repository', exitCode: 0, stdout: 'false' },
  { command: 'ls-tree --name-only cfg -- .claude/working-agreement.json', exitCode: 0, stdout: '.claude/working-agreement.json' },
  { command: 'ls-tree --name-only m1 -- .claude/working-agreement.json', exitCode: 0, stdout: '' },
  { command: 'ls-tree --name-only missing -- .claude/working-agreement.json', exitCode: 128, stdout: '' },
  { command: 'rev-parse cfg:.claude/working-agreement.json', exitCode: 0, stdout: 'config' },
  { command: 'rev-parse cfg^{tree}', exitCode: 0, stdout: 'config-tree' },
  { command: 'diff --name-only -z --no-renames --no-ext-diff m1 f2 -- :(top,glob)src/**', exitCode: 0, stdout: 'src/a.ts\0' },
  { command: 'diff --name-only -z --no-renames --no-ext-diff m1 f2 -- :(top,glob)docs/**', exitCode: 0, stdout: '' },
  // why: git diff --raw abbreviates blob ids, which never normalize to fixture names, so only an empty change is checked against real git.
  { command: 'diff --raw -z --no-renames --no-ext-diff f1 s1 --', exitCode: 0, stdout: '' },
  { command: 'rev-list --merges m1..g1', exitCode: 0, stdout: 'g1' },
  { command: 'rev-list --merges m1..f2', exitCode: 0, stdout: '' },
  { command: 'add -A', exitCode: 0, stdout: '' },
  { command: 'log --no-walk --format=%H:%G? f1', exitCode: 0, stdout: 'f1:N' },
  { command: 'log --no-walk --format=%H:%G? missing', exitCode: 128, stdout: '' },
  { command: 'diff-tree -r --no-commit-id -m f1', exitCode: 0, stdout: ':100644 100644 a0 a1 M\tsrc/a.ts' },
  { command: 'diff-tree -r --no-commit-id -m o1', exitCode: 0, stdout: ':000000 100644 0000000000000000000000000000000000000000 b1 A\tsrc/b.ts' },
  { command: 'diff-tree -r --no-commit-id -m g1', label: 'merge', exitCode: 0, stdout: ':100644 100644 a0 a1 M\tsrc/a.ts' },
  { command: 'diff-tree -r --no-commit-id -m m1', label: 'root', exitCode: 0, stdout: '' },
  { command: 'config --get-regexp ^alias\\.', exitCode: 1, stdout: '' },
  { command: '-C /repo ls-files --error-unmatch -- /repo/src/a.ts', exitCode: 0, stdout: 'src/a.ts' },
  { command: '-C /repo ls-files --error-unmatch -- /repo/src/new.ts', dirty: { 'src/new.ts': 'new' }, label: 'untracked', exitCode: 1, stdout: '' },
  { command: '-C /repo ls-files --error-unmatch -- /repo/src/new.ts', staged: { 'src/new.ts': 'new' }, label: 'only staged', exitCode: 0, stdout: 'src/new.ts' },
  { command: '-C /repo ls-files --error-unmatch -- /outside/x.sh', label: 'outside the repository', exitCode: 128, stdout: '' },
  { command: 'log -1 --format=%P g1', exitCode: 0, stdout: 'm1 f1' },
  { command: '-C /repo merge --no-gpg-sign --no-edit --no-ff m1', label: 'already merged', exitCode: 0, stdout: 'Already up to date.' },
  { command: '-C /repo merge --abort', label: 'no merge in progress', exitCode: 128, stdout: '' },
  { command: 'merge-tree --write-tree --name-only --no-messages f1 s1', label: 'same change on both sides', exitCode: 0, stdout: 'tree:src/a.ts=a1' },
  { command: 'merge-tree --write-tree --name-only --no-messages f2 s1', label: 'conflict', exitCode: 1, stdout: '' },
  { command: 'commit --no-gpg-sign -F -', stdin: 'change', label: 'nothing staged', exitCode: 1, stdout: '' },
  { command: 'write-tree', exitCode: 0, stdout: 'tree:src/a.ts=a0,src/m.ts=m2' },
  { command: '-C /config write-tree', exitCode: 0, stdout: 'config-tree' },
  { command: '-C /linked rev-parse --path-format=absolute --git-path index --show-object-format', exitCode: 0, stdout: '/repo.git/worktrees/linked/index\nsha1' },
  { command: '-C /repo status --porcelain=v2 -z --untracked-files=all', dirty: { 'src/a.ts': 'a1' }, label: 'tracked edit', exitCode: 0,
    stdout: '1 .M N... 100644 100644 100644 a0 a0 src/a.ts\0' },
  { command: '-C /repo status --porcelain=v2 -z --untracked-files=all', dirty: { 'src/a.ts': '', 'src/new.ts': 'new' },
    label: 'delete and untracked', exitCode: 0,
    stdout: '1 .D N... 100644 100644 000000 a0 a0 src/a.ts\0? src/new.ts\0' },
  { command: '-C /repo status --porcelain=v2 -z --untracked-files=all', staged: { 'src/a.ts': 'staged' },
    dirty: { 'src/a.ts': 'a0' }, label: 'index changed and working tree restored', exitCode: 0,
    stdout: '1 MM N... 100644 100644 100644 a0 staged src/a.ts\0' },
  { command: '-C /repo status --porcelain=v2 -z --untracked-files=all', staged: { 'src/new.ts': 'new' }, dirty: { 'src/new.ts': 'new' },
    label: 'new file staged', exitCode: 0, stdout: `1 A. N... 000000 100644 100644 ${'0'.repeat(40)} new src/new.ts\0` },
  { command: '-C /repo --literal-pathspecs add -- src/a.ts', dirty: { 'src/a.ts': 'a1' }, exitCode: 0, stdout: '' },
  { command: '-C /repo diff --cached --binary HEAD', exitCode: 0, stdout: '' },
  { command: 'branch -D missing', exitCode: 1, stdout: '' },
  { command: 'worktree remove --force /missing', exitCode: 128, stdout: '' },
  { command: 'worktree add --detach /linked m1', label: 'path taken', exitCode: 128, stdout: '' },
  { command: 'worktree move /missing /moved', label: 'not a worktree', exitCode: 128, stdout: '' },
  { command: 'worktree add -b feat /missing HEAD', label: 'branch taken', exitCode: 255, stdout: '' },
  { command: 'worktree lock --reason wa:sid /missing', label: 'not a worktree', exitCode: 128, stdout: '' },
  { command: 'worktree unlock /linked', label: 'not locked', exitCode: 128, stdout: '' },
  // why: git keeps the branch it made before the path check failed, and no later row reads it.
  { command: 'worktree add -b kept /linked HEAD', label: 'path taken', exitCode: 128, stdout: '' },
  { command: '-C /detached update-ref --no-deref HEAD o1', exitCode: 0, stdout: '' },
  { command: 'update-ref -d refs/heads/feat m1', label: 'moved branch', exitCode: 1, stdout: '' },
  { command: 'update-ref refs/heads/feat m1 f1', label: 'moved branch', exitCode: 128, stdout: '' },
  { command: 'update-ref refs/heads/other o1 o1', label: 'unmoved branch', exitCode: 0, stdout: '' },
  { command: '-C /repo read-tree -u -m m2 m2', exitCode: 0, stdout: '' },
  { command: 'commit-tree --no-gpg-sign missing -p m1 -p f1 -F -', stdin: 'merge', label: 'unknown tree', exitCode: 128, stdout: '' },
  { command: 'update-ref refs/heads/feat m1 ', label: 'existing branch', exitCode: 128, stdout: '' },
  // why: last, because the created branch outlives the row in the real repository.
  { command: 'update-ref refs/heads/spawned m1 ', exitCode: 0, stdout: '' },
  { command: 'update-ref refs/retired/1/20000101T000000Z m1 ', exitCode: 0, stdout: '' },

]

/** Pairs of commits and whether git gives them the same tree, as `<commit>^{tree}` reads it. */
export const treeChecks: TreeCheck[] = [
  { commits: ['WORKTREE', 'm2'], isSame: true },
  { commits: ['WORKTREE', 'm2'], isSame: false, dirty: { 'src/a.ts': 'a1', 'src/new.ts': 'new' } },
  { commits: ['WORKTREE', 'f1'], isSame: true, dirty: { 'src/a.ts': 'a1', 'src/m.ts': '' } },
  { commits: ['f1', 's1'], isSame: true },
  { commits: ['f1', 'g1'], isSame: true },
  { commits: ['m1', 'f1'], isSame: false },
  { commits: ['f2', 'g1'], isSame: false },
]

/**
 * Keeps the ref format, whose argument contains a space, intact for both runners.
 * @param command - A fixture command after git.
 * @returns The arguments without shell parsing.
 */
export function gitCheckArgs(command: string): string[] {
  const listing = command.match(/^for-each-ref (--format=.+?)(?: (refs\/\S*))?$/)
  return listing ? ['for-each-ref', listing[1] ?? '', ...listing[2] ? [listing[2]] : []] : command.split(' ')
}
