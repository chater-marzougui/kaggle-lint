/**
 * MAIN-world page script. Reads CodeMirror 6 state directly from the
 * Kaggle notebook page and answers extraction requests from the
 * isolated-world content script over window.postMessage.
 *
 * Registered with "world": "MAIN" in manifest.json, so this shares the
 * page's JS globals (including CodeMirror's page-JS expando properties)
 * but has no access to chrome.* APIs.
 */

import {
  EXTRACT_REQUEST,
  EXTRACT_RESPONSE,
  SCROLL_TO_CELL_LINE_REQUEST,
  SCROLL_TO_CELL_LINE_RESPONSE,
  APPLY_LINE_MARKERS_REQUEST,
  APPLY_LINE_MARKERS_RESPONSE,
  type PageExtractedCell,
  type ExtractResponseMessage,
  type ScrollToCellLineResponseMessage,
  type LineMarkerTarget,
  type ApplyLineMarkersResponseMessage,
} from './bridgeProtocol';
import { getWindowedListIndex } from '../utils/notebookIndex';

const LOADED_MARKER = '__kaggleLintPageExtractorLoaded';

/**
 * Best-effort shapes for the page's undocumented, live-probed globals (see
 * the file header and the doc comments below) — every property is optional
 * since these are unofficial APIs whose exact shape isn't guaranteed, but
 * naming and typing what this file actually reads/calls is still far more
 * useful than opting out of type-checking entirely with `any`.
 */
interface CodeMirrorView {
  state?: {
    doc: {
      toString(): string;
      lines: number;
      line(n: number): { from: number };
    };
  };
  domAtPos?: (pos: number) => { node: Node | null } | null;
  scrollDOM?: Element;
}

interface ElementWithCmView extends Element {
  cmView?: { view?: CodeMirrorView };
}

interface JupyterCellModel {
  type?: string;
  id?: string;
  sharedModel?: { getSource?: () => string };
}

interface JupyterCellEditor {
  setCursorPosition?: (position: { line: number; column: number }) => void;
  revealPosition?: (position: { line: number; column: number }) => void;
  editor?: CodeMirrorView;
}

interface JupyterCellWidget {
  model?: JupyterCellModel;
  editor?: JupyterCellEditor;
}

interface JupyterNotebookContent {
  widgets?: JupyterCellWidget[];
  scrollToItem?: (index: number) => void;
  activeCellIndex?: number;
}

interface JupyterApp {
  shell?: {
    currentWidget?: {
      content?: JupyterNotebookContent;
    };
  };
}

declare global {
  interface Window {
    jupyterapp?: JupyterApp;
    CodeMirror?: {
      EditorView?: {
        findFromDOM?: (editor: Element) => CodeMirrorView | null;
      };
    };
    __kaggleLintPageExtractorLoaded?: boolean;
  }
}

/**
 * Finds the CodeMirror 6 EditorView for an editor DOM node, if reachable
 * from MAIN-world JS. Tries the `cmView` expando CodeMirror attaches to
 * its root DOM element, then falls back to a global `CodeMirror.EditorView.findFromDOM`
 * if the page happens to expose one (feature-detected; most CM6 setups don't).
 */
function getEditorView(editor: Element): CodeMirrorView | null {
  const cmView = (editor as ElementWithCmView).cmView;
  if (cmView?.view?.state?.doc) {
    return cmView.view;
  }

  const globalCM = window.CodeMirror;
  if (globalCM?.EditorView?.findFromDOM) {
    const found = globalCM.EditorView.findFromDOM(editor);
    if (found?.state?.doc) {
      return found;
    }
  }

  return null;
}

/**
 * Extracts the full document text for one editor. Prefers the CM6 API
 * (sees the whole document, including lines Kaggle hasn't rendered);
 * falls back to joining `.cm-line` textContent for that editor only.
 */
function extractEditorText(editor: Element): string | null {
  const view = getEditorView(editor);
  if (view?.state) {
    const text = view.state.doc.toString();
    if (text.trim().length > 0) {
      return text;
    }
  }

  const lines = editor.querySelectorAll('.cm-line');
  if (lines.length === 0) {
    return null;
  }
  return Array.from(lines)
    .map((line) => line.textContent || '')
    .join('\n');
}

/**
 * Extracts cell source directly from the JupyterLab notebook model, when
 * this frame has one (window.jupyterapp is only present in the actual
 * notebook iframe — kkb-production.jupyter-proxy.kaggle.net — not the
 * outer kaggle.com page, so this naturally returns null in frames that
 * aren't the notebook itself).
 *
 * This is the reliable primary path: `model.sharedModel.getSource()`
 * returns each cell's FULL text regardless of what CodeMirror has
 * rendered, sidestepping two DOM-only limitations confirmed live against
 * Kaggle's actual notebook build: (1) the `cmView` expando this file's
 * CM6-API fallback below looks for does not exist on Kaggle's current
 * `.cm-editor` elements, so that path never fires; (2) even when it did,
 * CodeMirror 6 only mounts `.cm-line` DOM nodes for lines near the
 * viewport, so DOM-scraping a long cell only ever captures whatever
 * portion happens to be scrolled into view at extraction time — verified
 * on a live notebook where a 200+ line cell's DOM-visible line count
 * fluctuated between 1 and 86 depending on scroll position, while
 * `sharedModel.getSource()` on the same cell consistently returned its
 * full ~35,000-character source. `model.id` is the notebook's own stable
 * per-cell identifier — more authoritative than reading a `data-uuid`
 * DOM attribute, since the model is presumably what sets it.
 *
 * An empty array means the model was read and the notebook has no code —
 * authoritative, so the caller can drop cells it stored earlier. Null means
 * the model couldn't be read, and the caller should try the DOM.
 */
function extractViaJupyterModel(): PageExtractedCell[] | null {
  try {
    const app = window.jupyterapp;
    const widgets = app?.shell?.currentWidget?.content?.widgets;
    if (!Array.isArray(widgets) || widgets.length === 0) {
      return null;
    }

    const results: PageExtractedCell[] = [];
    let unreadable = false;
    widgets.forEach((cellWidget: JupyterCellWidget, index: number) => {
      const model = cellWidget?.model;
      if (!model?.type) {
        unreadable = true;
        return;
      }
      if (model.type !== 'code') {
        return;
      }
      const source = model.sharedModel?.getSource?.();
      if (typeof source !== 'string') {
        unreadable = true;
        return;
      }
      if (source.trim().length === 0) {
        return;
      }
      results.push({
        code: source,
        cellIndex: index,
        uuid: typeof model.id === 'string' ? model.id : null,
      });
    });

    return results.length === 0 && unreadable ? null : results;
  } catch {
    return null;
  }
}

/**
 * DOM-based fallback for frames without a reachable Jupyter model (or if
 * the model shape above ever changes). Numbers every `.jp-Cell` (code or
 * not) by its windowed-list index, or by DOM position if that's absent,
 * then extracts text for every `.jp-CodeCell .cm-editor` via the CM6 API
 * (currently never resolves on Kaggle's live DOM — see the doc comment on
 * extractViaJupyterModel above) or `.cm-line` scraping.
 */
function extractAllCellsViaDom(): PageExtractedCell[] {
  const allCells = Array.from(document.querySelectorAll('.jp-Cell'));
  const indexMap = new Map<Element, number>();
  allCells.forEach((cell, position) =>
    indexMap.set(cell, getWindowedListIndex(cell) ?? position)
  );

  const editors = Array.from(
    document.querySelectorAll('.jp-CodeCell .cm-editor')
  );
  const results: PageExtractedCell[] = [];

  for (const editor of editors) {
    const code = extractEditorText(editor);
    if (code === null || code.trim().length === 0) {
      continue;
    }

    const cellElement = editor.closest('.jp-Cell');
    const cellIndex =
      cellElement && indexMap.has(cellElement)
        ? indexMap.get(cellElement)!
        : -1;
    const uuid = cellElement?.getAttribute('data-uuid') ?? null;

    results.push({ code, cellIndex, uuid });
  }

  return results;
}

function extractAllCells(): {
  cells: PageExtractedCell[];
  source: 'model' | 'dom';
} {
  const modelCells = extractViaJupyterModel();
  if (modelCells) {
    return { cells: modelCells, source: 'model' };
  }
  return { cells: extractAllCellsViaDom(), source: 'dom' };
}

/**
 * Locates the cell widget for a uuid/cellIndex pair via the same
 * window.jupyterapp notebook-widget path extractViaJupyterModel() reads.
 * Prefers uuid (stable across virtualization); falls back to positional
 * index if the uuid isn't found (e.g. a stale click target from before a
 * cell was deleted).
 */
function findCellWidget(
  uuid: string | null,
  cellIndex: number
): {
  content: JupyterNotebookContent;
  widget: JupyterCellWidget;
  index: number;
} | null {
  const app = window.jupyterapp;
  const content = app?.shell?.currentWidget?.content;
  const widgets = content?.widgets;
  if (!content || !Array.isArray(widgets) || widgets.length === 0) {
    return null;
  }

  if (uuid) {
    const index = widgets.findIndex((w) => w?.model?.id === uuid);
    if (index !== -1) {
      return { content, widget: widgets[index], index };
    }
  }

  if (cellIndex >= 0 && cellIndex < widgets.length) {
    return { content, widget: widgets[cellIndex], index: cellIndex };
  }

  return null;
}

/**
 * Walks up from an element to find its nearest scrollable ancestor (an
 * element that both allows y-overflow and actually has overflow to
 * scroll). Generic DOM technique, deliberately independent of Jupyter/
 * CodeMirror internals or class names — see the note below on why that
 * matters here.
 */
function findScrollableAncestor(el: Element): Element | null {
  let node: Element | null = el.parentElement;
  while (node) {
    const style = getComputedStyle(node);
    const canScrollY =
      style.overflowY === 'auto' || style.overflowY === 'scroll';
    if (canScrollY && node.scrollHeight > node.clientHeight + 1) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Best-effort refinement of the reveal below: `content.scrollToItem`/
 * `editor.revealPosition` land the line at whatever edge their own
 * "nearest visible" scroll logic picks (observed live: no scroll if
 * already visible, top edge if approached from above, bottom edge if
 * approached from below), not the vertical center. This centers it
 * precisely and briefly highlights the exact line, by reading the real
 * CM6 EditorView through Jupyter's own editor wrapper — `@jupyterlab/
 * codemirror`'s CodeMirrorEditor class exposes the live view as its
 * `.editor` property, a proper object-graph reference reached via
 * window.jupyterapp, NOT the `cmView` DOM expando that doesn't exist on
 * Kaggle's build (see extractViaJupyterModel's doc comment above) — so
 * this isn't the same dead end.
 *
 * First attempt at this (superseded) set `view.scrollDOM.scrollTop`
 * directly — confirmed live to have no visible effect, because a Jupyter
 * cell's CM6 editor auto-grows to fit its content (no internal scrollbar
 * of its own); the vertical scrolling a user actually sees happens one
 * level up, in the notebook's own windowed/virtualized scroll container,
 * which `scrollDOM` isn't. Rather than hardcode that container's class
 * name (version-fragile, another guess), this walks up from the target
 * line's real DOM element (found via `domAtPos` — already confirmed
 * working, since the highlight below worked) to whichever ancestor
 * actually has overflow to scroll, and adjusts *that* element's
 * `scrollTop` by the exact pixel delta needed to center the line. Never
 * dispatches a CM6 transaction/effect — only reads layout (`getBoundingClientRect`)
 * and sets `scrollTop`, so there's no risk of mutating the wrong
 * instance's state. Silently no-ops if the view isn't shaped as
 * expected — the caller's `revealPosition` call already positioned the
 * view (just not centered), so this is a pure enhancement, never required
 * for `scrollToCellLine` to report success.
 *
 * Second attempt (superseded): looked up the line's DOM element via
 * `domAtPos` synchronously, right after the scroll calls above. Confirmed
 * live to only work when the line was already on-screen (no scroll
 * needed) — a scroll that actually had to move the viewport can defer
 * mounting the newly-visible cell's `.cm-line` nodes by a frame or more,
 * so reading `domAtPos` in the same synchronous tick found nothing yet.
 * See the bounded animation-frame poll below.
 */
/**
 * Resolves a document line number to its live, currently-mounted `.cm-line`
 * DOM node via the real CM6 EditorView's domAtPos() — works regardless of
 * virtualization state (returns null if that line genuinely isn't mounted,
 * rather than guessing). Shared by the scroll-to-line highlight below and
 * by the in-editor lint markers, both of which need exactly this lookup.
 */
function findLineElement(
  view: CodeMirrorView | null | undefined,
  line: number
): HTMLElement | null {
  const doc = view?.state?.doc;
  if (!doc || typeof view.domAtPos !== 'function') {
    return null;
  }
  try {
    const lineNumber = Math.min(Math.max(1, line), doc.lines);
    const linePos = doc.line(lineNumber).from;
    const domPos = view.domAtPos(linePos);
    const node: Node | null = domPos?.node ?? null;
    const el =
      node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
    const lineEl = el?.closest?.('.cm-line') as HTMLElement | null;
    return lineEl && lineEl.isConnected ? lineEl : null;
  } catch {
    return null;
  }
}

function centerAndHighlightLine(
  view: CodeMirrorView | null | undefined,
  line: number
): void {
  const applyToLine = (lineEl: HTMLElement): void => {
    try {
      const scroller = findScrollableAncestor(lineEl);
      if (scroller) {
        const scrollerRect = scroller.getBoundingClientRect();
        const lineRect = lineEl.getBoundingClientRect();
        const delta =
          lineRect.top +
          lineRect.height / 2 -
          (scrollerRect.top + scrollerRect.height / 2);
        scroller.scrollTop += delta;
      }
      lineEl.classList.add('kaggle-lint-line-highlight');
      setTimeout(
        () => lineEl.classList.remove('kaggle-lint-line-highlight'),
        2000
      );
    } catch {
      // Enhancement only.
    }
  };

  // The target line's DOM node may not be mounted yet immediately after
  // scrollToItem/revealPosition -- Kaggle's notebook is virtualized, and a
  // scroll that actually had to move the viewport (target was off-screen)
  // can defer mounting the newly-visible cell's .cm-line nodes by a frame
  // or more. Confirmed live: reading domAtPos synchronously only worked
  // when no scroll was needed at all. Poll a bounded number of animation
  // frames instead of assuming the DOM has already settled.
  const MAX_ATTEMPTS = 20;
  const poll = (attemptsLeft: number): void => {
    const lineEl = findLineElement(view, line);
    if (lineEl) {
      applyToLine(lineEl);
      return;
    }
    if (attemptsLeft <= 0) {
      return;
    }
    requestAnimationFrame(() => poll(attemptsLeft - 1));
  };

  poll(MAX_ATTEMPTS);
}

const LINE_MARKER_CLASSES = [
  'kaggle-lint-line-error',
  'kaggle-lint-line-warning',
  'kaggle-lint-line-info',
] as const;

const LINE_MARKER_SEVERITY_RANK: Record<string, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

function clearLineMarkersInDom(): void {
  const marked = document.querySelectorAll(
    '.cm-line.kaggle-lint-line-error, .cm-line.kaggle-lint-line-warning, .cm-line.kaggle-lint-line-info'
  );
  marked.forEach((el) => {
    el.classList.remove(...LINE_MARKER_CLASSES);
    el.removeAttribute('title');
  });
}

/**
 * Applies (or, given an empty array, only clears) in-editor lint markers.
 * Runs entirely in MAIN world because only here is the real CM6
 * EditorView (via findCellWidget/domAtPos) available to reliably resolve a
 * document line number to its DOM node — the isolated-world content script
 * has no equivalent signal on Kaggle's actual page (no gutter exists to
 * read from; live-probed and confirmed absent).
 */
function applyLineMarkersInMain(targets: LineMarkerTarget[]): number {
  clearLineMarkersInDom();

  const bestSeverityByLine = new Map<
    HTMLElement,
    LineMarkerTarget['severity']
  >();
  const titlesByLine = new Map<HTMLElement, string[]>();

  for (const target of targets) {
    const found = findCellWidget(target.uuid, target.cellIndex);
    const view = found?.widget?.editor?.editor;
    if (!view) continue;
    const lineEl = findLineElement(view, target.cellLine);
    if (!lineEl) continue;

    const current = bestSeverityByLine.get(lineEl);
    if (
      !current ||
      LINE_MARKER_SEVERITY_RANK[target.severity] <
        LINE_MARKER_SEVERITY_RANK[current]
    ) {
      bestSeverityByLine.set(lineEl, target.severity);
    }
    const titles = titlesByLine.get(lineEl) ?? [];
    titles.push(target.title);
    titlesByLine.set(lineEl, titles);
  }

  bestSeverityByLine.forEach((severity, lineEl) => {
    lineEl.classList.add(`kaggle-lint-line-${severity}`);
  });
  titlesByLine.forEach((titles, lineEl) => {
    lineEl.setAttribute('title', titles.join('\n'));
  });

  return bestSeverityByLine.size;
}

/**
 * Scrolls the notebook to a cell and reveals a specific line inside it,
 * using Jupyter's own virtualization-aware widget/editor APIs (expected
 * shape for JupyterLab 4 — live-probe target, see this milestone's
 * notes.md). Never touches CodeMirror state/effects directly: cross-
 * instance CM6 dispatch is a known trap, and the `cmView` expando this
 * file's DOM-fallback extraction path looks for doesn't exist on Kaggle's
 * current build anyway (see extractViaJupyterModel's doc comment above).
 */
function scrollToCellLine(
  uuid: string | null,
  cellIndex: number,
  line: number
): boolean {
  try {
    const found = findCellWidget(uuid, cellIndex);
    if (!found) {
      return false;
    }
    const { content, widget, index } = found;

    if (typeof content.scrollToItem === 'function') {
      content.scrollToItem(index);
    } else {
      content.activeCellIndex = index;
    }

    const editor = widget?.editor;
    const position = { line: Math.max(0, line - 1), column: 0 };
    if (editor && typeof editor.setCursorPosition === 'function') {
      editor.setCursorPosition(position);
    }
    if (editor && typeof editor.revealPosition === 'function') {
      editor.revealPosition(position);
    }

    centerAndHighlightLine(editor?.editor, line);

    return true;
  } catch {
    return false;
  }
}

function handleMessage(event: MessageEvent): void {
  if (event.source !== window) {
    return;
  }
  const data = event.data;
  if (!data || typeof data.requestId !== 'string') {
    return;
  }

  if (data.type === EXTRACT_REQUEST) {
    const { cells, source } = extractAllCells();
    const response: ExtractResponseMessage = {
      type: EXTRACT_RESPONSE,
      requestId: data.requestId,
      cells,
      source,
    };
    window.postMessage(response, '*');
    return;
  }

  if (data.type === SCROLL_TO_CELL_LINE_REQUEST) {
    const ok = scrollToCellLine(
      typeof data.uuid === 'string' ? data.uuid : null,
      typeof data.cellIndex === 'number' ? data.cellIndex : -1,
      typeof data.line === 'number' ? data.line : 1
    );
    const response: ScrollToCellLineResponseMessage = {
      type: SCROLL_TO_CELL_LINE_RESPONSE,
      requestId: data.requestId,
      ok,
    };
    window.postMessage(response, '*');
    return;
  }

  if (data.type === APPLY_LINE_MARKERS_REQUEST) {
    const targets: LineMarkerTarget[] = Array.isArray(data.targets)
      ? data.targets
      : [];
    const markedCount = applyLineMarkersInMain(targets);
    const response: ApplyLineMarkersResponseMessage = {
      type: APPLY_LINE_MARKERS_RESPONSE,
      requestId: data.requestId,
      markedCount,
    };
    window.postMessage(response, '*');
  }
}

// Guard against double registration: manifest.json's all_frames + two
// overlapping match patterns can inject this script more than once per frame.
if (!window[LOADED_MARKER]) {
  window[LOADED_MARKER] = true;
  window.addEventListener('message', handleMessage);
}
