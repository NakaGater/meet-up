# meet-up live transcript bridge (Chrome extension, optional)

> **EXPERIMENTAL — NOT VERIFIED AGAINST THE REAL NOTION APP.**
> Notion's DOM is undocumented and changes without notice. The default CSS selectors in this
> extension are *best guesses*; nobody has confirmed them on a real AI Meeting Notes block.
> Expect to tune them (see "Tuning the selectors") before this works at all, and to re-tune
> them when Notion ships UI changes. The backend works without this extension; this is only a hedge.

## Why it exists

The backend normally polls the Notion API for the meeting transcript. It is unverified whether
Notion exposes the transcript through the API *while recording is still in progress*. If it does
not, the board would only fill in after the meeting. This extension runs in a participant's
browser on `notion.so` / `notion.com`, notices that a meeting-notes block is recording, reads the
transcript lines from the page, and pushes them to the backend's push-ingestion API:

| When | Call |
| --- | --- |
| recording indicator appears | `POST {apiBase}/api/meetings` (Bearer admin key, `{title}`) -> a push-source board |
| transcript lines appear / change | `POST {apiBase}/api/meetings/{id}/segments` (Bearer edit key, <= 200 segments per request, only new or changed lines) |
| indicator gone for 60 s | `POST {apiBase}/api/meetings/{id}/end` |

A small panel in the bottom-right corner of the Notion page shows the status, the last error and
the board link (open / copy edit link / copy view link).

## Install ("Load unpacked")

```sh
npm install                 # once, in the repository root
node extension/build.mjs    # bundles into extension/dist
```

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** -> select the `extension/dist` directory.
3. Open the extension's **Details -> Extension options** and set
   - **API base URL** — the HTTP API origin of your meet-up deployment (`http://localhost:<port>` for the local dev server),
   - **Admin key** — the deployment's admin key.
4. Press **Save** and accept the permission prompt for the API origin (the extension only asks for
   that one origin, on demand; nothing but `storage` and the Notion hosts is granted at install).
5. Reload any open Notion tabs. Settings are read when a tab loads.

Only one person per meeting should run the extension: every browser that sees the recording
creates its own board.

## Tuning the selectors

All four selectors are plain CSS and are edited on the options page.

| Setting | Meaning | Default (UNVERIFIED guess) |
| --- | --- | --- |
| Meeting block root | Element wrapping one AI Meeting Notes block. Empty = whole page. | `.notion-transcription-block, .notion-meeting_notes-block, .notion-meeting-notes-block` |
| Recording indicator | Exists inside the root **only while recording** (e.g. the Stop button). Its presence starts a board; its absence for 60 s ends it. | `[aria-label*="Stop" i], [aria-label*="停止"], [data-recording="true"]` |
| Transcript line | One element per transcript line inside the root. | `.notion-text-block` |
| Title | Meeting title inside the root. Empty / no match = tab title. | `[placeholder*="meeting" i], [placeholder*="ミーティング"]` |

How to find working values:

1. Start a test recording in Notion in Chrome and open DevTools (F12) on that tab.
2. Inspect the meeting block. Find the outermost element that belongs to it (Notion blocks
   usually carry `data-block-id` and a `notion-<type>-block` class) -> **root**.
3. Inspect something that is only rendered during recording (Stop button, timer, "recording"
   badge) -> **recording indicator**. Verify in the console, during and after recording:
   `document.querySelector('<root>').querySelector('<indicator>')` must be an element, then `null`.
4. Open the transcript view and inspect one line -> **transcript line**. Verify
   `document.querySelectorAll('<root> <line>')` returns exactly one element per line and does
   not match summary/notes text or both a parent and its child (that would duplicate text).
5. Save, reload the Notion tab, start recording. The panel should say `Live · N lines sent`.

Details that matter when choosing the line selector:

- If the line element itself has a `data-block-id`, that is used as the stable `sourceId`, so
  edits to a line are reported as revisions. Otherwise the id is `line-<index>` (position among
  the matched elements); if Notion inserts or virtualises lines, positions shift and lines are
  re-sent as revisions (harmless for the board, but noisier).
- A line of the form `Name: text` (ASCII or full-width colon, name up to 40 characters) is split
  into speaker and text.
- The transcript must be visible in the page. Lines Notion does not render (collapsed
  transcript, virtualised list) cannot be read.

## Known limitations

- Works only when the page is open in Chrome (or another Chromium browser) — not in the Notion
  desktop or mobile apps.
- If the tab is closed mid-meeting the board is not ended by the extension; the backend's idle
  timeout ends it.
- A pause longer than 60 s ends the board; resuming creates a new one (with the full transcript).
- The admin key is kept in `chrome.storage.local` of the browser profile. Requests are made by
  the background service worker and only to the configured API base.

## Layout

```
manifest.json     MV3 manifest (storage + notion hosts; API origin is an optional host permission)
options.html      options page          panel.css   floating panel styles
build.mjs         esbuild -> dist/
src/config.ts     settings model, default selectors, normalisation, permission pattern
src/extract.ts    DOM + selectors -> {recording, title, segments}
src/api.ts        relay (background, injected fetch) + typed API client (content script)
src/session.ts    state machine: create once -> push new/changed (<=200) -> end once, with retry
src/coalesce.ts   burst-collapsing trigger for the MutationObserver
src/panel.ts      floating status panel
src/content.ts    content-script bootstrap     src/background.ts  service-worker bootstrap
src/options.ts    options-page wiring          src/chrome.d.ts    minimal chrome.* typings
```

## Development

```sh
npx vitest run extension
npx tsc --noEmit -p extension/tsconfig.json
npx stryker run -m 'extension/src/**/*.ts,!extension/src/**/*.test.ts' --tempDirName .stryker-tmp/ext \
  --incrementalFile reports/stryker-inc-ext.json --concurrency 1 --reporters clear-text,progress
```

`content.ts`, `background.ts` and `options.ts` are logic-free bootstraps and are excluded from
mutation testing with a documented `// Stryker disable all`; the first two are smoke-tested in
`src/content.test.ts`.
