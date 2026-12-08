import { rowKinds } from '../../hooks/domain/rows'
import type { RowKind } from '../../hooks/domain/rows'
import type { FlowRow, FlowView } from '../../types'

/** The published rows the running test broke the catalog with, which the kit's wrapper fails the test on. */
export const rowFaults: string[] = []

/**
 * Checks every keyed row of a published view against the row catalog: its kind is in the catalog, and its severity and its key are the
 * kind's, and so is its action, absence included, so a row a producer built, coloured or gave an act by hand fails the test that published it.
 * @param view - The view published, or null for none.
 */
export function checkRows(view: FlowView | null): void {
  const rows: FlowRow[] = view ? [...view.meta, ...view.notes, ...view.violations ?? []] : []
  for (const row of rows) {
    const kind: RowKind | undefined = (rowKinds as Record<string, RowKind>)[row.kind]
    if (!kind) rowFaults.push(`${row.key} row of kind ${row.kind}, which the catalog does not hold`)
    else if (kind.severity !== row.severity) rowFaults.push(`${row.key} row of kind ${row.kind} with severity ${row.severity}, not the catalog's ${kind.severity}`)
    else if (kind.key !== row.key) rowFaults.push(`${row.key} row of kind ${row.kind}, whose catalog key is ${kind.key}`)
    else if (actionOf(kind) !== row.action) rowFaults.push(`${row.key} row of kind ${row.kind} with action ${row.action ?? 'none'}, not the catalog's ${actionOf(kind) ?? 'none'}`)
  }
}

/**
 * Reads the act a catalog kind declares.
 * @param kind - The kind.
 * @returns Its act, or undefined for a kind that names none.
 */
function actionOf(kind: RowKind): string | undefined {
  return 'action' in kind ? kind.action : undefined
}
