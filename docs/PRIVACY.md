# Privacy Policy — Segue

Effective date: 2026-12-29

Segue processes conversations locally inside your browser. It has no backend server, no analytics, no accounts, and makes zero external network requests.

## Data Read
- When you click **Scan chat** (or **Refresh**), the extension reads the currently open conversation on `https://chatgpt.com`, `https://claude.ai`, or `https://gemini.google.com` to build a JSON or Markdown export.
- When you open the popup on a supported tab, a lightweight `GET_IDENTITY` check reads only the current URL, page title, and optional conversation ID to match an existing session cache entry.

## Data Stored
- **`chrome.storage.local` (persists across restarts):** Your `auto_scroll`, `last_n`, and `handoff_instructions` preferences. If a possible secret is detected in edited handoff instructions, saving to disk is blocked.
- **`chrome.storage.session` (RAM only, cleared when Chrome closes):** Up to 5 recent scan results and turn selections, keyed by URL and optional conversation ID. Scans with detected possible secrets are not cached.
- **Downloads & clipboard:** Files are created locally only when you click Download or Copy.

## Data Shared
- None. No conversation text, metadata, or secrets ever leave your device through this extension.

## Contact
- For questions or privacy issues, open an issue at https://github.com/ysfw/segue/issues.
