/**
 * The one definition of a live copy, read by the kit's Bats tests and the mod's world tests: each case is the content of the live-copy
 * marker under the project root (null: no file), or, with `layout`, a marker that is a dangling link or whose `.devkit` directory is a
 * file instead; the reading both readers give it; and the state word a not-live warning or refusal names. Only a listing that proves
 * the marker absent reads as no marker, and a state that is not a plain word (letters, digits, hyphens) reads as unreadable.
 * It is code, since the mod's test kit imports only code; the Bats tests read it through node.
 */
export const liveMarkerStates = {
  path: '.devkit/live.json',
  cases: [
    { name: 'no marker', content: null, reading: 'live' },
    { name: 'live', content: '{"projectId":"p","controllerId":"c","epoch":3,"transferId":null,"state":"live"}\n', reading: 'live' },
    { name: 'fenced', content: '{"projectId":"p","controllerId":"c","epoch":3,"transferId":"t","state":"fenced"}\n', reading: 'not live', names: 'fenced' },
    { name: 'receiving', content: '{"projectId":"p","controllerId":"c","epoch":3,"transferId":"t","state":"receiving"}\n', reading: 'not live', names: 'receiving' },
    { name: 'staged', content: '{"projectId":"p","controllerId":"c","epoch":3,"transferId":"t","state":"staged"}\n', reading: 'not live', names: 'staged' },
    { name: 'copy', content: '{"projectId":"p","controllerId":"c","epoch":2,"transferId":"t","state":"copy"}\n', reading: 'not live', names: 'copy' },
    { name: 'unreadable: not JSON', content: '{"state":"li', reading: 'not live', names: 'unreadable' },
    { name: 'unreadable: no state', content: '{"projectId":"p"}\n', reading: 'not live', names: 'unreadable' },
    { name: 'unreadable: empty', content: '', reading: 'not live', names: 'unreadable' },
    { name: 'unreadable: a state with a trailing newline', content: '{"state":"live\\n"}\n', reading: 'not live', names: 'unreadable' },
    { name: 'unreadable: a dangling link', content: null, layout: 'dangling-link', reading: 'not live', names: 'unreadable' },
    { name: 'unreadable: .devkit is a file', content: null, layout: 'parent-file', reading: 'not live', names: 'unreadable' },
  ],
}
