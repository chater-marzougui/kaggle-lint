# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Chrome extension (Manifest V3) that lints Python code inside Kaggle notebook cells in the browser. TypeScript + React monorepo managed with npm workspaces and Turborepo.

## Commands

Run from repo root unless noted.

```bash
npm install                # install all workspace deps
npm run build              # turbo run build — builds core → ui-components → extension in dependency order
npm run dev                # turbo run dev --parallel — watch mode for all packages
npm test                   # turbo run test (jest in packages/core and packages/extension)
npm run lint                # turbo run lint (eslint per package)
npm run lint:fix           # eslint --fix across packages/
npm run type-check         # turbo run type-check (tsc --noEmit per package)
npm run format / format:check   # prettier over **/*.{ts,tsx,json,md}
```

Single package / single test:

```bash
cd packages/core && npm run build          # tsc && copy pyodide assets into dist/pyodide
cd packages/core && npm test               # jest
cd packages/core && npx jest buildNotebookSource.test.ts   # single test file
cd packages/core && npm run test:watch
cd packages/extension && npm run build      # webpack --config webpack.config.js
cd packages/extension && npm run dev        # webpack --watch
```

Loading the built extension: `npm run build`, then load `packages/extension/dist/` as an unpacked extension via `chrome://extensions`.

## Architecture

Three workspace packages build in dependency order via Turborepo (`build` task has `dependsOn: ["^build"]`): **core → ui-components → extension**.

### `packages/core` — `@kaggle-lint/core`

Pure TypeScript linting logic, no DOM dependencies, usable standalone in Node.

- `types/index.ts` — shared types: `LintError`, `Severity`.
- `notebook/buildNotebookSource.ts` — concatenates a notebook's cells into one source string for a single whole-notebook lint pass (magic commands/shell escapes blanked in place, line counts preserved), plus `mapLineToCell()` to map a diagnostic's global line back to `(cellIndex, cellLine)`. Shared by both engines below — this is what gives correct cross-cell scoping (a variable defined in cell 1 is recognized in cell 3) for free, via real Python/Rust scoping on one concatenated "file," instead of a hand-rolled cross-cell context tracker.
- `notebook/severityMapping.ts` — `classifySeverity()` (a shared code-prefix heuristic: F-codes → error, else → warning — neither engine's real API exposes severity natively) and `mapDiagnostics()` (applies the offset-mapping above plus severity/rule tagging). Also shared by both engines.
- `engines/flake8Shim.ts` — `PYTHON_SHIM`, the Python source run once inside Pyodide. Calls flake8's real `Application`/`StyleGuide`/`BaseFormatter` API (not raw `pyflakes`) once per lint against one whole-notebook source string built by `notebook/buildNotebookSource.ts`. The browser/Pyodide-loading glue lives in `packages/extension/src/offscreen/pyodideRuntime.ts`, not here — this file only owns the pure Python string.
- The ruff engine (`@astral-sh/ruff-wasm-web`, no Python/Pyodide involved) lives entirely in `packages/extension/src/offscreen/ruffRuntime.ts` — nothing ruff-specific lives in `packages/core`.
- The extension picks flake8 or ruff at runtime based on user settings (`EngineClient`, parameterized by engine) — they are not composed, and there is no third "handmade" engine anymore (removed; it duplicated what real Python tooling does better and required touching three files per rule).
- `pyodide/` assets are copied into `dist/pyodide` by the `copy-pyodide` build step and later consumed by the extension's webpack copy plugin — **core must be built before extension**, even though extension's webpack aliases `@kaggle-lint/core`/`@kaggle-lint/ui-components` to their `src/` (not `dist/`) for TS compilation.

### `packages/ui-components` — `@kaggle-lint/ui-components`

React components only (`Overlay`, `ErrorList`, `ErrorItem`), CSS-modules-style scoped styling, no linting logic. Peer-deps on React 18; depends on `@kaggle-lint/core` only for types.

### `packages/extension` — `@kaggle-lint/extension`

Wires core + ui-components into a Chrome MV3 extension via webpack.

- Main entry points (`background/`, `offscreen/` and `page/pageExtractor.ts` are also separate webpack entries): `content/index.tsx` (injected into Kaggle notebook pages, mounts `ContentApp`) and `popup/index.tsx` (toolbar popup, mounts `PopupApp`).
- `page/pageExtractor.ts` — MAIN-world script (a separate manifest content script) and the primary way cells are read: full source from JupyterLab's own model (`window.jupyterapp` … `model.sharedModel.getSource()`), regardless of what Kaggle has rendered. Falls back to `.cm-line` text if the model is unreadable. Also handles scroll-to-line and in-editor line markers, since only MAIN world can reach the CodeMirror `EditorView`. It has no `chrome.*` access; it talks to the content script over `window.postMessage` (`page/bridgeProtocol.ts`).
- `utils/KaggleDomParser.ts` — isolated-world client for that bridge. If the bridge doesn't reply within 1.5s, it scrapes rendered `.cm-line` text itself. Both DOM fallbacks only see rendered lines and number cells by `data-windowed-list-index`, not DOM order. All of this is coupled to Kaggle's undocumented frontend and is the most likely thing to break; read `docs/kaggle-dom-reference.md` before changing it.
- `utils/CodeMirrorManager.ts` — the cell store that linting reads from. A `'model'` read is complete and replaces the store; DOM-fallback reads are partial and only merge into it.
- `content/ContentApp.tsx` is the central control loop: extracts cells → sends them to whichever engine (`flake8` or `ruff`) `settings.linterEngine` names, via `EngineClient` (`chrome.runtime` messaging to the background service worker, which relays to the offscreen document) → lints → feeds errors into `<Overlay>`. Settings are persisted via `chrome.storage.sync` and pushed to the content script via `chrome.runtime.onMessage` (`runLinter` / `toggleOverlay` / `settingsChanged` message types) from the popup. Keyboard shortcuts (Ctrl+Shift+L re-lint, Ctrl+Shift+H toggle overlay) are bound directly in this component.
- `webpack.config.js` copies `manifest.json`, icons, `Overlay.css` from ui-components, `popup.css` from `src/popup/popup.css`, `pyodide/` from `packages/core/dist/pyodide`, and the ruff `.wasm` from `@astral-sh/ruff-wasm-web`.
- `manifest.json` content script matches are scoped to `kaggle.com/code/*/*/edit` and Kaggle's Jupyter proxy domain; `web_accessible_resources` exposes only `pyodide/*` and `icons/*`, to those same two origins.

## CI

`.github/workflows/ci.yml` runs four independent jobs (lint, type-check, test, build) on push/PR to `main`/`develop`/`copilot/**`; `.github/workflows/release.yml` builds and packages the extension on version tags.
