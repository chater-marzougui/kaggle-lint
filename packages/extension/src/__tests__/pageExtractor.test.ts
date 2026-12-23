import '../page/pageExtractor';
import {
  EXTRACT_REQUEST,
  type ExtractResponseMessage,
} from '../page/bridgeProtocol';

/**
 * Drives the extractor through its real message interface. The request is
 * dispatched by hand because jsdom's postMessage leaves `event.source` null,
 * which the extractor (correctly) rejects.
 */
function requestExtraction(): ExtractResponseMessage {
  const post = jest.spyOn(window, 'postMessage').mockImplementation(() => {});
  window.dispatchEvent(
    new MessageEvent('message', {
      source: window,
      data: { type: EXTRACT_REQUEST, requestId: 'req-1' },
    })
  );
  const response = post.mock.calls[0][0] as ExtractResponseMessage;
  post.mockRestore();
  return response;
}

function codeWidget(id: string, source: string) {
  return {
    model: { type: 'code', id, sharedModel: { getSource: () => source } },
  };
}

const markdownWidget = { model: { type: 'markdown', id: 'md' } };

function setWidgets(widgets: unknown[]): void {
  window.jupyterapp = {
    shell: { currentWidget: { content: { widgets } } },
  } as Window['jupyterapp'];
}

function domCell(code: string, windowedIndex?: number): string {
  const attr =
    windowedIndex === undefined
      ? ''
      : `data-windowed-list-index="${windowedIndex}"`;
  return `<div class="jp-Cell jp-CodeCell" ${attr}><div class="cm-editor"><div class="cm-content"><div class="cm-line">${code}</div></div></div></div>`;
}

describe('pageExtractor', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    delete window.jupyterapp;
  });

  describe('Jupyter model path', () => {
    it('returns code cells with their notebook index', () => {
      setWidgets([markdownWidget, codeWidget('a', 'x = 1')]);

      expect(requestExtraction()).toMatchObject({
        source: 'model',
        cells: [{ code: 'x = 1', cellIndex: 1, uuid: 'a' }],
      });
    });

    it('reports an authoritative empty result when every code cell is blank', () => {
      setWidgets([codeWidget('a', ''), codeWidget('b', '  \n')]);

      expect(requestExtraction()).toMatchObject({ source: 'model', cells: [] });
    });

    it('reports an authoritative empty result when only markdown cells remain', () => {
      setWidgets([markdownWidget]);

      expect(requestExtraction()).toMatchObject({ source: 'model', cells: [] });
    });

    it('falls back to the DOM when code cell sources are unreadable', () => {
      setWidgets([{ model: { type: 'code', id: 'a' } }]);
      document.body.innerHTML = domCell('x = 1');

      expect(requestExtraction()).toMatchObject({
        source: 'dom',
        cells: [{ code: 'x = 1' }],
      });
    });

    it('falls back to the DOM when widget models are unrecognizable', () => {
      setWidgets([{}]);
      document.body.innerHTML = domCell('x = 1');

      expect(requestExtraction().source).toBe('dom');
    });
  });

  describe('DOM fallback', () => {
    it('numbers cells by data-windowed-list-index, not DOM order', () => {
      document.body.innerHTML = domCell('second', 5) + domCell('first', 2);

      expect(requestExtraction().cells).toMatchObject([
        { code: 'second', cellIndex: 5 },
        { code: 'first', cellIndex: 2 },
      ]);
    });

    it('uses DOM position when the attribute is absent', () => {
      document.body.innerHTML = domCell('a') + domCell('b');

      expect(requestExtraction().cells.map((c) => c.cellIndex)).toEqual([0, 1]);
    });
  });
});
