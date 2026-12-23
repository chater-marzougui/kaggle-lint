import { createNewCellDetector } from '../content/newCellDetector';

function makeCell(): HTMLElement {
  const cell = document.createElement('div');
  cell.className = 'jp-Cell jp-CodeCell';
  return cell;
}

describe('createNewCellDetector', () => {
  let notebook: HTMLElement;
  let observer: MutationObserver;
  let hasNewCell: (mutations: MutationRecord[]) => boolean;

  /** Runs a DOM change and feeds the real mutation records to the detector. */
  function detect(change: () => void): boolean {
    change();
    return hasNewCell(observer.takeRecords());
  }

  beforeEach(() => {
    document.body.innerHTML = '<div class="jp-Notebook"></div>';
    notebook = document.querySelector('.jp-Notebook') as HTMLElement;
    notebook.append(makeCell());
    hasNewCell = createNewCellDetector(document);
    observer = new MutationObserver(() => {});
    observer.observe(document.body, { childList: true, subtree: true });
  });

  afterEach(() => observer.disconnect());

  it('detects a pasted cell', () => {
    expect(detect(() => notebook.append(makeCell()))).toBe(true);
  });

  it('detects a cell nested inside an added wrapper', () => {
    const wrapper = document.createElement('div');
    wrapper.append(makeCell());
    expect(detect(() => notebook.append(wrapper))).toBe(true);
  });

  it('ignores a known cell that scrolling unmounts and remounts', () => {
    const cell = notebook.querySelector('.jp-Cell') as HTMLElement;
    detect(() => cell.remove());
    expect(detect(() => notebook.append(cell))).toBe(false);
  });

  it('remembers every cell added in one batch', () => {
    const a = makeCell();
    const b = makeCell();
    detect(() => {
      notebook.append(a);
      notebook.append(b);
    });
    detect(() => b.remove());
    expect(detect(() => notebook.append(b))).toBe(false);
  });

  it('ignores added nodes that are not cells', () => {
    const line = document.createElement('div');
    line.className = 'cm-line';
    expect(detect(() => notebook.append(line, 'text'))).toBe(false);
  });
});
