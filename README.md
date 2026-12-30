<div align="center">

<img src="assets/icon.svg" alt="Segue logo" width="64" height="64" />

# Segue

**Carry AI conversations across ChatGPT, Claude, and Gemini**

Local-only Manifest V3 extension for Chromium and Firefox that exports open chats as JSON or Markdown with zero backend.

<p>
  <img src="https://img.shields.io/badge/Manifest-V3-4285F4?style=flat-square&logo=googlechrome&logoColor=white" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.8" />
  <img src="https://img.shields.io/badge/Vite-6-646CFF?style=flat-square&logo=vite&logoColor=white" alt="Vite 6" />
  <img src="https://img.shields.io/badge/Vitest-3-6E9F18?style=flat-square&logo=vitest&logoColor=white" alt="Vitest 3" />
  <img src="https://img.shields.io/badge/Chrome-116%2B-18181B?style=flat-square" alt="Chrome 116+" />
  <img src="https://img.shields.io/badge/Firefox-115%2B-FF7139?style=flat-square&logo=firefox&logoColor=white" alt="Firefox 115+" />
  <img src="https://img.shields.io/badge/License-MIT-52525B?style=flat-square" alt="MIT License" />
</p>

<p>
  <a href="#demo">Demo</a> ·
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#security-and-privacy">Privacy</a> ·
  <a href="#verification">Verification</a> ·
  <a href="#extending">Extending</a>
</p>

</div>

When you hit a rate limit or want a second opinion mid-task, Segue reads the conversation already open in your browser tab and exports it into a portable JSON (schema `1.0`) or Markdown file you can drop into another AI. Everything runs locally inside your browser with no server, no account, no API keys, and zero runtime dependencies. It adapts its popup palette to the active site, supports mixed English and Arabic (RTL) threads, and flags likely secrets before export.

## Demo

https://github.com/user-attachments/assets/c1844d5e-1324-461a-90e4-da04c708f4fc

## Architecture

Segue compiles into three isolated Manifest V3 bundles via `scripts/build.mjs`: a popup page (`dist/popup.html` + relative `dist/assets/*`), a classic IIFE content script (`dist/content.js`), and a classic IIFE background script (`dist/background.js`). The same build copies `dist/` to `dist-firefox/` and rewrites only `dist-firefox/manifest.json` for Gecko (`background.scripts` and `browser_specific_settings.gecko`).

| Layer | Technology |
| :--- | :--- |
| Extension platform | Manifest V3 (Chromium 116+ via `dist/`, Firefox 115+ via `dist-firefox/`, strict `script-src 'self'; object-src 'none';`) |
| Popup UI | Vanilla TypeScript, semantic HTML, CSS custom property skins (`src/popup/themes.css`) |
| Site extraction | DOM + open shadow-DOM adapters for `chatgpt.com`, `claude.ai`, and `gemini.google.com` |
| Serialization & safety | Pure TypeScript Markdown/HTML converter, YAML-safe frontmatter, regex secret scanner |
| Build & tests | TypeScript 5.8 (`strict`), Vite 6 (ES2022 IIFE bundles), Vitest 3 + jsdom |

<details>
<summary>Repository layout</summary>

```text
segue/
├── assets/          Source extension icon (icon.svg)
├── docs/            PRIVACY.md
├── public/          manifest.json and exported 16/32/48/128 PNG icons
├── scripts/         build.mjs (version-parity check + Vite build + IIFE check + dist-firefox/)
├── src/
│   ├── adapters/    chatgpt.ts, claude.ts, gemini.ts, shared.ts, index.ts
│   ├── background/  Background script (service worker on Chromium, event script on Firefox)
│   ├── content/     index.ts, auto-scroll.ts, theme.ts
│   ├── core/        document.ts, exporters.ts, html-to-markdown.ts, markdown.ts, secrets.ts
│   ├── popup/       popup.ts, storage.ts, export.ts, popup.css, themes.css
│   ├── types/       segue.ts (schema v1.0), messages.ts (IPC guards & filename sanitizer)
│   ├── __tests__/   Vitest + jsdom test suites and HTML fixtures (`fixtures/*.html`)
│   └── platforms.ts DOM-free platform registry (hostnames, labels, title rules)
├── popup.html       Vite popup entry
├── package.json     Extension scripts (zero runtime dependencies)
├── tsconfig.json    TypeScript configuration
└── LICENSE          MIT license
```

</details>

## Install

Segue is distributed through [GitHub Releases](https://github.com/ysfw/segue/releases) as `segue-chrome.zip` (Chromium, renamed from `segue.zip`) and `segue-firefox.zip` (Firefox/Gecko). No Node.js install is required for end users.

### Chromium (tested on Chrome; built for Chromium-based browsers)

1. Open the [latest release](https://github.com/ysfw/segue/releases/latest) and download **`segue-chrome.zip`**.
2. Extract `segue-chrome.zip` into a permanent folder (for example `~/Extensions/segue`). The browser loads directly from this folder, so keep it where it is.
3. Open `chrome://extensions` in your address bar (or `edge://extensions` / `brave://extensions` / `opera://extensions`).
4. Turn on **Developer mode** using the toggle in the top-right corner.
5. Click **Load unpacked** and select the extracted folder that contains `manifest.json` (not the `.zip` file itself).
6. Refresh any already-open ChatGPT, Claude, or Gemini tab once so `content.js` injects.
7. Pin **Segue** from the puzzle-piece Extensions icon, open a conversation, and click **Scan chat**.

> **Updating:** Download the new `segue-chrome.zip`, extract it over the same folder (replacing existing files), click the reload icon on the **Segue** card in `chrome://extensions`, and refresh open AI tabs.

### Firefox (tested on Firefox 115+; built for Gecko-based browsers)

Release builds of Firefox require AMO-signed `.xpi` files for permanent installs. For local testing before AMO signing, load temporarily:

1. Build from source (`npm run build`) or extract **`segue-firefox.zip`**.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Click **Load Temporary Add-on…** and select `manifest.json` inside `dist-firefox/` (or the extracted folder).
4. Refresh any open ChatGPT, Claude, or Gemini tab once (and allow site access via the Extensions button if prompted).

### Build from source

Requires Node.js 20+ and `zip` (for packaging).

```bash
git clone https://github.com/ysfw/segue.git
cd segue
npm install
npm run check     # typecheck + tests + build into dist/ and dist-firefox/
npm run package   # runs check and writes segue-chrome.zip and segue-firefox.zip
```

Load `dist/` in `chrome://extensions` (**Load unpacked**) or `dist-firefox/manifest.json` in `about:debugging#/runtime/this-firefox`.

## How it works

### Supported URLs

Exact HTTPS hostnames declared in `src/platforms.ts` and `public/manifest.json`:

- `https://chatgpt.com/*`
- `https://claude.ai/*`
- `https://gemini.google.com/*`

### Extraction and auto-scroll

Opening the popup does not scrape automatically. It sends a lightweight `GET_IDENTITY` check (URL, page title, and optional conversation ID) to restore a matching RAM cache entry if one exists; otherwise it shows **Scan chat**.

- **Visible capture:** Reads turns, attachments, and open Canvas/Artifact panels across shadow DOM boundaries (`chatgpt.com` app-shell and classic layouts, `claude.ai`, and `gemini.google.com`).
- **Auto-scroll sweep (optional):** Settles at the top of virtualized/reversed scrollers (up to 25 checks), then sweeps downward with no step or wall-clock cap on advancing chats until no scroll space remains (or 3 stalled checks without scroll/height progress). Supports **Stop** cancellation and restores scroll position relative to the bottom unless the URL or conversation ID changes.
- **Overlap merging:** Deduplicates overlapping viewport batches while keeping intentionally repeated turns and stripping zero-width drift.

### Export, trimming, and warnings

- Select **All**, **Last N**, or individual turns, and edit handoff instructions before exporting.
- Exports save as `<Title> Segue.json` or `<Title> Segue.md`, falling back to `Segue.<ext>` if the title is empty, generic, or contains a detected secret. Control/bidi characters, illegal path characters, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`) are sanitized within UTF-8 byte limits.
- On Chromium, downloads up to `1.45 MB` use `data:` URLs (reliable even when Chrome's "Ask where to save" dialog closes the popup); larger exports switch to `blob:` URLs with cleanup on `downloads.onChanged` (staying under Chromium's 2 MiB `data:` limit). On Firefox, `data:` URLs are converted to background-owned `blob:` URLs with `saveAs: true` because Firefox blocks `data:` URLs in `downloads.download`.
- Local secret checks scan messages, artifact content/titles, warnings, and instructions before export and redact secret-bearing titles.

## Security and privacy

See [`docs/PRIVACY.md`](docs/PRIVACY.md) for the full privacy policy.

| Area | Behavior |
| :--- | :--- |
| Network | Zero external requests, zero analytics, zero backend |
| CSP | `script-src 'self'; object-src 'none';` |
| `chrome.storage.local` | Persists `auto_scroll`, `last_n`, and `handoff_instructions` (secret-bearing edits are blocked from disk) |
| `chrome.storage.session` | RAM-only cache (max 5 chats, `CACHE_VERSION = 2`); scans containing detected secrets are not cached |
| Permissions | `downloads`, `clipboardWrite`, `storage`, plus exact HTTPS host patterns for the 3 sites |
| Background validation | Verifies popup sender URL, download MIME/URL allowlist, and serializes concurrent download queue writes on Chromium |

## Verification

```bash
npm run typecheck   # tsc --noEmit
npm test            # Vitest unit/jsdom tests (adapters, auto-scroll, markdown, secrets, storage, background)
npm run build       # scripts/build.mjs (version parity + Vite passes + IIFE checks + dist-firefox/)
npm run check       # Runs all three
npm run package     # Runs check and produces segue-chrome.zip and segue-firefox.zip
```

Debugging:
- **Chrome popup:** Right-click inside the popup and choose **Inspect**.
- **Content script:** Open DevTools on the chat tab and inspect `content.js`.
- **Chrome service worker:** On `chrome://extensions`, click **service worker** on the Segue card.
- **Firefox:** On `about:debugging#/runtime/this-firefox`, click **Inspect** on the Segue card.

## Extending

- **Add an AI platform:** Add metadata to `src/platforms.ts`, match `host_permissions` and `content_scripts[0].matches` in `public/manifest.json`, create `src/adapters/<platform>.ts` (implement `getConversationId` if chats share a URL and `isStreaming` if detectable), register it in `src/adapters/index.ts`, and add light/dark `:root[data-source="<id>"]` blocks in `src/popup/themes.css`.
- **Add an export format:** Add MIME/extension entries to `ALLOWED_DOWNLOAD_MIMES` and `ALLOWED_DOWNLOAD_EXTS` (`src/types/messages.ts`) and `STRICT_DATA_URL_REGEX` (`src/background/index.ts`), widen `ExportFormat["id"]` and register it in `src/core/exporters.ts`, add buttons in `popup.html`, and wire them in `src/popup/popup.ts`.

## Documentation

- [`docs/PRIVACY.md`](docs/PRIVACY.md) — privacy policy

## Disclaimer

Segue is an independent, unofficial tool. It is not affiliated with, endorsed by, or sponsored by OpenAI (ChatGPT), Anthropic (Claude), or Google (Gemini). Product names are used solely to describe supported websites.

Note that each provider's Terms of Service contain broad restrictions on automated or programmatic extraction. Segue is local-only, user-initiated, and reads only what is already rendered in your browser tab without calling private backend APIs, but you are responsible for how you use it on each service.
