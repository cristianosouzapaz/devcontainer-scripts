import type { Next, NextResult, PaneCloseInput, RenderElement, RenderPropsOf } from 'claude-code'

import type { CorePort, PaneView } from '../core/core-port'
import { refreshView } from '../core/pane-view'
import { readRunLog } from '../core/run-view'
import { dismissViolations } from '../core/violation-store'
import { isReviewable } from '../domain/rows'
import { createFeaturePort } from '../core/feature-port'
import { startHandoff, startNewSession } from '../features/handoff'
import { openIssueInBrowser } from '../lib/github'
import { renderFlowPane } from '../ui/pane'
import { readShownRows } from '../ui/pane-layout'
import type { PaneElements } from '../ui/pane-sections'
import { renderRunLog } from '../ui/run-log'
import { renderProgress } from '../ui/progress'
import { openProgressView } from '../core/progress-publish'

type PaneProps = Pick<RenderPropsOf['Pane'], 'bodyColumns' | 'scroll'>

/**
 * Changes the content drawn by the persistent Flow pane and resets its Escape behavior.
 * @param port - The engine calls.
 * @param paneView - The view to draw.
 * @param closeOnEscape - Whether Escape requests a person close.
 * @returns Once the view and pane options are updated.
 */
async function showPaneView(port: CorePort, paneView: PaneView, closeOnEscape?: true): Promise<void> {
  await port.writePaneView(paneView)
  await port.openPane(closeOnEscape)
}

/**
 * Draws the Flow pane, ending quietly with an empty tree when the host abandons the render.
 *
 * @param port - The engine calls.
 * @param elements - The element table, from `$.ui.resolve(e)`.
 * @param props - The pane's props: its body's width and height.
 * @param signal - The render's dispatch signal, which aborts when a newer render supersedes it.
 * @returns The pane.
 */
export async function handlePaneRender(port: CorePort, elements: PaneElements, props: PaneProps, signal: AbortSignal): Promise<RenderElement> {
  try {
    return await drawPane(port, elements, props)
  } catch (error) {
    // why: the host discards an abandoned render and cuts its `$` calls, so their rejection is not a failure.
    if (signal.aborted) return <elements.Box />
    throw error
  }
}

/**
 * Draws the Flow pane from the stored view, with issue buttons and the session action.
 *
 * @param port - The engine calls.
 * @param elements - The element table, from `$.ui.resolve(e)`.
 * @param props - The pane's props: its body's width and height.
 * @returns The pane.
 */
async function drawPane(port: CorePort, elements: PaneElements, props: PaneProps): Promise<RenderElement> {
  const view = await port.readView()
  const paneView = await port.readPaneView()
  if (paneView === 'progress') return renderProgress(elements, await port.readProgress(), props.bodyColumns, props.scroll.bodyRows)
  if (paneView === 'run-log') {
    const log = await readRunLog(port)
    return renderRunLog(elements, log.runs, view?.selectedRunId, props.bodyColumns, async selectedRunId => {
      await port.patchView(current => ({ ...current, selectedRunId }))
    }, () => { void showPaneView(port, 'flow') }, log.unavailable)
  }
  const liveRun = await port.readLiveRun()
  // why: only what the window certainly showed counts as drawn, never a note below it, one scrolled past, or one a live run may push down.
  const window = { offset: props.scroll.offset, rows: props.scroll.bodyRows }
  // why: `d` reviews only what this render certainly showed whole, never a row below the window the user has not seen.
  const reviewable = new Set(view ? readShownRows(view, props.bodyColumns, window, !!liveRun).filter(row => isReviewable(row.kind)) : [])
  return renderFlowPane(elements, view, liveRun, { columns: props.bodyColumns, rows: props.scroll.bodyRows }, {
    openIssue: async issueNumber => {
      const opened = await openIssueInBrowser(port.processes, issueNumber)
      if (opened.isOk) return
      await port.patchView(current => ({ ...current, openFailure: { issue: issueNumber, reason: opened.error, url: current.issues.find(issue => issue.number === issueNumber)?.url ?? '' } }))
    },
    dismissViolations: async () => {
      // why: `d` records a review, never a silence: only kinds the catalog flags take one, each is logged, and /flow status lists them.
      await dismissViolations(port, (view?.violations ?? []).filter(note => reviewable.has(note)).map(note => note.factId))
      await refreshView(port, { isQuiet: true })
    },
    copyMerge: async surface => {
      // why: the copy waits on the host, so its outcome is set on the view published by then, never on the one read before it.
      const text = (await port.readView())?.notes.find(note => note.kind === 'merge' || note.kind === 'merge-waiting')?.value
      if (!text) return
      const mergeCopy = await port.copy(text, surface)
      // why: a paint meanwhile may name another command, which was not the one copied, so only the same command is marked.
      await port.patchView(current => current.notes.find(note => note.kind === 'merge' || note.kind === 'merge-waiting')?.value === text ? { ...current, mergeCopy } : current)
    },
    // why: the handoff judges a running or carried handoff itself, so its refusal reaches the person as a toast, never as a silent press.
    startNewSession: () => { void startNewSession(createFeaturePort(port)).then(refusal => { if (refusal) port.toast(refusal) }) },
    startHandoff: () => {
      if (view?.footer?.isRunning) return port.logDebug('working-agreement: Continue in new session is ignored: a handoff is already running')
      void startHandoff(createFeaturePort(port))
    },
    openRunLog: () => { void showPaneView(port, 'run-log', true) },
    openProgress: () => { void openProgressView(port) },
  })
}

/**
 * Turns a person close of the Run log view into a return to Flow.
 * @param port - The engine calls.
 * @param event - The pane close request.
 * @param next - The remaining close chain.
 * @returns Once the pane is restored or the close passes through.
 */
export async function handlePaneClose(port: CorePort, event: PaneCloseInput, next: Next<'ui.close'>): Promise<NextResult<'ui.close'>> {
  if (event.origin.kind === 'person' && await port.readPaneView() !== 'flow') {
    await showPaneView(port, 'flow')
    return { value: undefined }
  }
  return next(event)
}
