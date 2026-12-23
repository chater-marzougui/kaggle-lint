/**
 * Notebook-order index JupyterLab 4's windowed list puts on each `.jp-Cell`,
 * or null when absent. Prefer this over the element's position in
 * `querySelectorAll('.jp-Cell')`: Kaggle's DOM order doesn't reliably match
 * notebook order (see docs/kaggle-dom-reference.md).
 */
export function getWindowedListIndex(cell: Element): number | null {
  const index = Number.parseInt(
    cell.getAttribute('data-windowed-list-index') ?? '',
    10
  );
  return Number.isInteger(index) ? index : null;
}
