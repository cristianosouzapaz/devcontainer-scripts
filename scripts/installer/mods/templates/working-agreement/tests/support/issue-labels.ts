/** How an issue read's own labels list is broken: left out, truncated, or holding a label with no name. */
export type LabelsFault = 'missing' | 'truncated' | 'nameless'

/** The fields spawn's issue read asks for, which tell that read apart from the others. */
export const issueStartFields = '{state title labels(first:100){pageInfo{hasNextPage} nodes{name}}}'

/**
 * Answers an issue read's own labels list as spawn's strict read asks for it, broken by a fault if one is given.
 * @param labels - The label names.
 * @param fault - How to break the list.
 * @returns The issue's fields holding its labels list, none when the list is missing.
 */
export function answerLabels(labels: string[], fault?: LabelsFault): Record<string, unknown> {
  if (fault === 'missing') return {}
  const nodes: Record<string, unknown>[] = labels.map(name => ({ name }))
  return { labels: { pageInfo: { hasNextPage: fault === 'truncated' }, nodes: fault === 'nameless' ? [...nodes, { color: 'ff0000' }] : nodes } }
}
