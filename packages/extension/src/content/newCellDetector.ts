/**
 * Tells a cell the user added (paste, insert, undo of a delete) apart from
 * one Kaggle's virtualization is merely mounting again on scroll. Both look
 * like an added `.jp-Cell` to a MutationObserver, but remounting reuses the
 * same element, so any element seen before is not new.
 */
export function createNewCellDetector(
  root: Document
): (mutations: MutationRecord[]) => boolean {
  const seen = new WeakSet<Element>(root.querySelectorAll('.jp-Cell'));

  return (mutations) => {
    let found = false;
    const visit = (cell: Element) => {
      if (seen.has(cell)) return;
      seen.add(cell);
      found = true;
    };

    for (const mutation of mutations) {
      mutation.addedNodes.forEach((node) => {
        if (!(node instanceof Element)) return;
        if (node.classList.contains('jp-Cell')) visit(node);
        node.querySelectorAll('.jp-Cell').forEach(visit);
      });
    }
    return found;
  };
}
