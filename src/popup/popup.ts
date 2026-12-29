import {
  DEFAULT_HANDOFF_INSTRUCTION,
  buildHandoffDocument,
  cleanupMessages,
  selectLastNMessages,
} from "../core/document";
import type { ExportFormat } from "../core/exporters";
import { detectSecrets, hasAnySecretInText, scanMessageSecretLabels } from "../core/secrets";
import {
  UNTITLED_CONVERSATION,
  detectPlatformFromUrl,
  isGenericTitle,
  type SourcePlatform,
} from "../platforms";
import type {
  HandoffDocument,
  HandoffMessage,
  PageTheme,
  RawExtraction,
  SecretFinding,
} from "../types/segue";
import {
  EXTRACT_PORT_NAME,
  isExtractResponse,
  isIdentityResponse,
  type CancelExtractRequest,
  type ExtractRequest,
} from "../types/messages";
import { copyExport, downloadExport } from "./export";
import {
  STORAGE_KEYS,
  loadCachedExtraction,
  loadSavedPreferences,
  saveCachedExtraction,
  saveCachedSelection,
  saveInstructions,
  savePreference,
  scheduleSaveInstructions,
} from "./storage";

const SVG_NS = "http://www.w3.org/2000/svg";
const CONFIRM_MS = 1400;
const PREVIEW_SLICE_RAW = 240;
const PREVIEW_MAX_CHARS = 120;
const POSITIVE_INT_REGEX = /^\d+$/;

const METADATA_FIELD_LABELS: Record<string, string> = {
  url: "URL",
  title: "title",
  instructions: "handoff instructions",
  attachments: "attachments",
  warnings: "warnings",
};

interface PopupState {
  extraction: RawExtraction | null;
  conversationId: string | null;
  isCached: boolean;
  cleanedMessages: HandoffMessage[];
  messageSecretLabels: Map<number, string[]>;
  staticSecretFindings: SecretFinding[];
  extractionHasStaticSecrets: boolean;
  selectedIndexes: Set<number>;
  instructions: string;
  theme: PageTheme;
  isScanning: boolean;
  lastBannerSignature: string;
}

const state: PopupState = {
  extraction: null,
  conversationId: null,
  isCached: false,
  cleanedMessages: [],
  messageSecretLabels: new Map(),
  staticSecretFindings: [],
  extractionHasStaticSecrets: false,
  selectedIndexes: new Set(),
  instructions: DEFAULT_HANDOFF_INSTRUCTION,
  theme: "light",
  isScanning: false,
  lastBannerSignature: "",
};

// Guards async tab/message callbacks against stale responses after Stop or a newer scan.
let activeExtractSeq = 0;
let activeRequestId: string | null = null;
let activePort: chrome.runtime.Port | null = null;
let activeTabId: number | null = null;

function requireElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required popup element #${id}`);
  }
  return el as T;
}

const els = {
  cacheIndicator: requireElement<HTMLSpanElement>("cache-indicator"),
  refreshBtn: requireElement<HTMLButtonElement>("refresh-btn"),
  refreshBtnLabel: requireElement<HTMLSpanElement>("refresh-btn-label"),
  statePanel: requireElement<HTMLElement>("state-panel"),
  stateMessage: requireElement<HTMLParagraphElement>("state-message"),
  retryBtn: requireElement<HTMLButtonElement>("retry-btn"),
  workspace: requireElement<HTMLDivElement>("workspace"),
  chatTitle: requireElement<HTMLHeadingElement>("chat-title"),
  chatMeta: requireElement<HTMLParagraphElement>("chat-meta"),
  warningsContainer: requireElement<HTMLDivElement>("warnings-container"),
  autoScrollRow: requireElement<HTMLLabelElement>("auto-scroll-row"),
  autoScrollToggle: requireElement<HTMLInputElement>("auto-scroll-toggle"),
  selectAllBtn: requireElement<HTMLButtonElement>("select-all-btn"),
  lastNInput: requireElement<HTMLInputElement>("last-n-input"),
  selectLastBtn: requireElement<HTMLButtonElement>("select-last-btn"),
  turnsList: requireElement<HTMLUListElement>("turns-list"),
  instructionsInput: requireElement<HTMLTextAreaElement>("instructions-input"),
  resetInstructionsBtn: requireElement<HTMLButtonElement>("reset-instructions-btn"),
  downloadJsonBtn: requireElement<HTMLButtonElement>("download-json-btn"),
  copyJsonBtn: requireElement<HTMLButtonElement>("copy-json-btn"),
  downloadMdBtn: requireElement<HTMLButtonElement>("download-md-btn"),
  copyMdBtn: requireElement<HTMLButtonElement>("copy-md-btn"),
  statusLine: requireElement<HTMLParagraphElement>("status-line"),
};

function getSystemTheme(): PageTheme {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applySkin(source: SourcePlatform | "neutral", theme?: PageTheme): void {
  document.documentElement.dataset.source = source;
  if (theme) {
    state.theme = theme;
    document.documentElement.dataset.theme = theme;
  }
}

function createSvgIcon(paths: ReadonlyArray<string>, strokeWidth = "2"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", strokeWidth);
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

function createBannerIcon(tone: "warn" | "danger"): SVGSVGElement {
  return createSvgIcon(
    tone === "danger"
      ? ["M12 2 4 5v6c0 5.5 3.4 10.6 8 11 4.6-.4 8-5.5 8-11V5l-8-3Z", "M12 8v4", "M12 16h.01"]
      : [
          "m10.29 3.86-8.48 14.14A2 2 0 0 0 3.53 21h16.94a2 2 0 0 0 1.72-3L13.71 3.86a2 2 0 0 0-3.42 0Z",
          "M12 9v4",
          "M12 17h.01",
        ],
  );
}

function setStatus(message: string, tone: "ok" | "error" = "ok"): void {
  els.statusLine.textContent = message;
  els.statusLine.title = message;
  els.statusLine.dataset.tone = tone;
}

const confirmTimers = new WeakMap<HTMLButtonElement, number>();
const originalIcons = new WeakMap<HTMLButtonElement, SVGSVGElement>();

function flashButtonConfirmed(button: HTMLButtonElement): void {
  const existingTimer = confirmTimers.get(button);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }
  const currentSvg = button.querySelector("svg");
  if (currentSvg && !originalIcons.has(button)) {
    originalIcons.set(button, currentSvg);
  }
  const original = originalIcons.get(button);
  if (original && currentSvg) {
    currentSvg.replaceWith(createSvgIcon(["m5 12 4.5 4.5L19 7"], "2.2"));
  }
  button.dataset.confirmed = "true";
  const timer = window.setTimeout(() => {
    delete button.dataset.confirmed;
    const activeSvg = button.querySelector("svg");
    if (original && activeSvg) {
      activeSvg.replaceWith(original);
    }
    confirmTimers.delete(button);
  }, CONFIRM_MS);
  confirmTimers.set(button, timer);
}

function setExportButtonsDisabled(disabled: boolean): void {
  els.downloadJsonBtn.disabled = disabled;
  els.copyJsonBtn.disabled = disabled;
  els.downloadMdBtn.disabled = disabled;
  els.copyMdBtn.disabled = disabled;
}

function syncRefreshButton(show: boolean): void {
  els.refreshBtn.hidden = !show;
  if (!show) return;
  els.refreshBtn.dataset.mode = state.isScanning ? "stop" : "refresh";
  if (state.isScanning) {
    els.refreshBtn.title = "Stop active scan";
    els.refreshBtnLabel.textContent = "Stop";
  } else {
    els.refreshBtn.title = state.extraction ? "Re-scan this chat" : "Scan this chat";
    els.refreshBtnLabel.textContent = state.extraction ? "Refresh" : "Scan";
  }
}

function setScanningUi(scanning: boolean): void {
  state.isScanning = scanning;
  els.autoScrollToggle.disabled = scanning;
  if (scanning) {
    syncRefreshButton(true);
    setExportButtonsDisabled(true);
  } else {
    syncRefreshButton(Boolean(state.extraction));
  }
}

function showStatePanel(
  message: string,
  tone: "loading" | "empty" | "warn" | "error",
  action?: { label: string; primary?: boolean },
): void {
  if (message) {
    els.stateMessage.hidden = false;
    if (tone === "warn" || tone === "error") {
      const text = document.createElement("span");
      text.textContent = message;
      els.stateMessage.replaceChildren(createBannerIcon(tone === "error" ? "danger" : "warn"), text);
    } else {
      els.stateMessage.textContent = message;
    }
  } else {
    els.stateMessage.replaceChildren();
    els.stateMessage.hidden = true;
  }
  els.statePanel.dataset.loading = String(tone === "loading");
  els.statePanel.dataset.tone = tone;
  if (action) {
    els.retryBtn.textContent = action.label;
    els.retryBtn.className = `btn ${action.primary ? "btn-primary" : "btn-secondary"} state-retry-btn`;
    els.retryBtn.hidden = false;
  } else {
    els.retryBtn.hidden = true;
  }
  els.statePanel.hidden = false;
  els.workspace.hidden = true;
  if (!state.isScanning) {
    syncRefreshButton(false);
  }
}

function showWorkspace(): void {
  els.statePanel.dataset.loading = "false";
  els.retryBtn.hidden = true;
  els.statePanel.hidden = true;
  els.workspace.hidden = false;
  syncRefreshButton(true);
}

function getSelectedMessages(): HandoffMessage[] {
  return state.cleanedMessages.filter((msg) => state.selectedIndexes.has(msg.index));
}

function buildCurrentDocument(now = new Date()): HandoffDocument | null {
  if (!state.extraction) return null;
  const selected = getSelectedMessages();
  if (selected.length === 0 && state.extraction.artifacts.length === 0) return null;
  return buildHandoffDocument(
    state.extraction,
    selected,
    state.cleanedMessages.length,
    els.instructionsInput.value || state.instructions,
    now,
  );
}

function formatCompactCount(value: number): string {
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(value);
}

function buildSecretSummary(selected: ReadonlyArray<HandoffMessage>): string | null {
  // Reuse precomputed message/static findings and only scan live instructions on input.
  const msgHits = new Map<string, number[]>();
  for (const msg of selected) {
    const labels = state.messageSecretLabels.get(msg.index);
    if (!labels) continue;
    for (const label of labels) {
      const indexes = msgHits.get(label) ?? [];
      indexes.push(msg.index);
      msgHits.set(label, indexes);
    }
  }

  const instructionsFindings = detectSecrets({
    messages: [],
    instructions: els.instructionsInput.value || state.instructions,
  });

  const parts: string[] = [];
  for (const [label, indexes] of msgHits.entries()) {
    parts.push(`${label} (msg ${indexes.join(", ")})`);
  }
  for (const finding of [...state.staticSecretFindings, ...instructionsFindings]) {
    if (finding.scope === "artifact") {
      parts.push(`${finding.label} (artifact: ${finding.artifactTitles.join(", ")})`);
    } else if (finding.scope === "metadata") {
      const readableFields = finding.metadataFields.map((f) => METADATA_FIELD_LABELS[f] ?? f);
      parts.push(`${finding.label} (${readableFields.join(", ")})`);
    }
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

function renderBanners(
  doc: HandoffDocument | null,
  selected: ReadonlyArray<HandoffMessage>,
): void {
  const warnings = doc ? doc.warnings : (state.extraction?.warnings ?? []);
  const secretSummary = state.extraction ? buildSecretSummary(selected) : null;
  const signature = JSON.stringify({ warnings, secretSummary });
  if (signature === state.lastBannerSignature) return;
  state.lastBannerSignature = signature;

  els.warningsContainer.replaceChildren();
  for (const warning of warnings) {
    const banner = document.createElement("div");
    banner.className = "banner banner-warn";
    const text = document.createElement("span");
    text.textContent = warning;
    banner.append(createBannerIcon("warn"), text);
    els.warningsContainer.appendChild(banner);
  }

  if (secretSummary) {
    const banner = document.createElement("div");
    banner.className = "banner banner-danger";
    const text = document.createElement("span");
    text.textContent = `Possible secret detected: ${secretSummary}. Review before sharing.`;
    banner.append(createBannerIcon("danger"), text);
    els.warningsContainer.appendChild(banner);
  }
}

function renderMetaAndButtons(): void {
  if (!state.extraction) return;
  const selected = getSelectedMessages();
  const doc = buildCurrentDocument();
  const totalCount = state.cleanedMessages.length;

  els.chatTitle.textContent = state.extraction.title || UNTITLED_CONVERSATION;
  const parts = [`${selected.length}/${totalCount} msgs`];
  if (doc) {
    parts.push(`~${formatCompactCount(doc.estimated_tokens)} tok`);
  }
  if (state.extraction.attachments.length > 0) {
    const count = state.extraction.attachments.length;
    parts.push(`${count} ${count === 1 ? "file" : "files"}`);
  }
  if (state.extraction.artifacts.length > 0) {
    const count = state.extraction.artifacts.length;
    parts.push(`${count} ${count === 1 ? "artifact" : "artifacts"}`);
  }
  els.chatMeta.textContent = parts.join(" · ");

  setExportButtonsDisabled(state.isScanning || !doc);
  renderBanners(doc, selected);
}

function renderTurnsList(): void {
  const fragment = document.createDocumentFragment();
  for (const msg of state.cleanedMessages) {
    const item = document.createElement("li");
    item.className = "turn-item";

    const label = document.createElement("label");
    label.className = "turn-label";

    const checkbox = document.createElement("input");
    checkbox.className = "turn-check";
    checkbox.type = "checkbox";
    checkbox.dataset.index = String(msg.index);
    checkbox.checked = state.selectedIndexes.has(msg.index);

    const index = document.createElement("span");
    index.className = "turn-index";
    index.textContent = String(msg.index);

    const role = document.createElement("span");
    role.className = "turn-role";
    role.dataset.role = msg.role;
    role.textContent = msg.role === "user" ? "You" : "AI";

    const preview = document.createElement("span");
    preview.className = "turn-preview";
    preview.setAttribute("dir", "auto");
    preview.textContent = msg.content
      .slice(0, PREVIEW_SLICE_RAW)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, PREVIEW_MAX_CHARS);

    label.append(checkbox, index, role, preview);
    const secretLabels = state.messageSecretLabels.get(msg.index);
    if (secretLabels && secretLabels.length > 0) {
      const srNotice = document.createElement("span");
      srNotice.className = "sr-only";
      srNotice.textContent = `, possible secret: ${secretLabels.join(", ")}`;
      label.appendChild(srNotice);
    }

    item.appendChild(label);
    fragment.appendChild(item);
  }
  els.turnsList.replaceChildren(fragment);
}

function applyExtraction(
  data: RawExtraction,
  cleaned: HandoffMessage[],
  selectedIndexes: Set<number>,
  conversationId: string | null,
  isCached: boolean,
): void {
  state.extraction = data;
  state.conversationId = conversationId;
  state.isCached = isCached;
  state.cleanedMessages = cleaned;
  state.messageSecretLabels = scanMessageSecretLabels(cleaned);
  state.staticSecretFindings = detectSecrets({
    messages: [],
    artifacts: data.artifacts,
    warnings: data.warnings,
    url: data.url,
    title: data.title,
    attachments: data.attachments,
  });
  state.extractionHasStaticSecrets =
    state.messageSecretLabels.size > 0 || state.staticSecretFindings.length > 0;
  state.selectedIndexes = selectedIndexes;
  state.lastBannerSignature = "";
  els.cacheIndicator.hidden = !isCached;
  renderTurnsList();
  renderMetaAndButtons();
  showWorkspace();
}

function clearExtractionState(): void {
  state.extraction = null;
  state.conversationId = null;
  state.isCached = false;
  state.cleanedMessages = [];
  state.messageSecretLabels = new Map();
  state.staticSecretFindings = [];
  state.extractionHasStaticSecrets = false;
  state.selectedIndexes = new Set();
  state.lastBannerSignature = "";
  els.cacheIndicator.hidden = true;
}

function disconnectActivePort(): void {
  if (activePort) {
    try {
      activePort.disconnect();
    } catch {
      // Port may already be closed if the tab navigated or reloaded.
    }
    activePort = null;
  }
}

function cancelActiveScan(): void {
  activeExtractSeq++;
  const tabId = activeTabId;
  const requestId = activeRequestId;
  activeRequestId = null;
  activeTabId = null;
  disconnectActivePort();

  if (tabId !== null && requestId) {
    const cancelMsg: CancelExtractRequest = { type: "CANCEL_EXTRACT", requestId };
    void chrome.tabs.sendMessage(tabId, cancelMsg).catch(() => undefined);
  }
  setScanningUi(false);
  if (state.extraction) {
    els.cacheIndicator.hidden = !state.isCached;
    showWorkspace();
    setStatus("Scan stopped.");
  } else {
    showStatePanel("Scan stopped.", "empty", { label: "Scan again", primary: true });
  }
}

function formatConnectionError(message: string): {
  text: string;
  tone: "warn" | "error";
  retryable: boolean;
} {
  if (message.includes("Receiving end does not exist")) {
    return {
      text: "Reload this tab once to connect Segue.",
      tone: "warn",
      retryable: true,
    };
  }
  if (message.includes("Extension context invalidated")) {
    return {
      text: "Extension updated. Reload this tab, then reopen Segue.",
      tone: "warn",
      retryable: false,
    };
  }
  if (message.includes("message port closed")) {
    return {
      text: "Lost connection to this tab during the scan. Try again.",
      tone: "warn",
      retryable: true,
    };
  }
  return { text: `Could not read this chat: ${message}`, tone: "error", retryable: true };
}

function retryAction(retryable: boolean, label = "Retry"): { label: string } | undefined {
  return retryable ? { label } : undefined;
}

async function extractFromActiveTab(mode: "cache-only" | "scan"): Promise<void> {
  const seq = ++activeExtractSeq;
  disconnectActivePort();
  activeRequestId = null;
  activeTabId = null;

  setStatus("");
  if (mode === "scan") {
    els.cacheIndicator.hidden = true;
    setScanningUi(true);
    showStatePanel(
      els.autoScrollToggle.checked
        ? "Scrolling top-to-bottom to capture full history…"
        : "Reading this chat…",
      "loading",
    );
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (seq !== activeExtractSeq) return;

    const platform = tab?.id && tab.url ? detectPlatformFromUrl(tab.url) : null;
    if (!tab?.id || !tab.url || !platform) {
      clearExtractionState();
      els.autoScrollRow.hidden = true;
      applySkin("neutral", getSystemTheme());
      showStatePanel("Open a ChatGPT, Claude, or Gemini conversation tab first.", "empty");
      return;
    }

    applySkin(platform.id, getSystemTheme());
    els.autoScrollRow.hidden = false;

    let expectedUrl = tab.url;
    let liveConversationId: string | null = null;

    if (mode === "cache-only") {
      // Check live URL, conversation ID, and title before trusting cache so same-URL SPAs don't mix chats.
      let idRaw: unknown;
      try {
        idRaw = await chrome.tabs.sendMessage(tab.id, { type: "GET_IDENTITY" });
      } catch (err) {
        if (seq !== activeExtractSeq) return;
        clearExtractionState();
        const formatted = formatConnectionError(err instanceof Error ? err.message : String(err));
        showStatePanel(formatted.text, formatted.tone, retryAction(formatted.retryable));
        return;
      }
      if (seq !== activeExtractSeq) return;
      if (isIdentityResponse(idRaw) && idRaw.ok) {
        const livePlatform = detectPlatformFromUrl(idRaw.url);
        if (!livePlatform) {
          clearExtractionState();
          els.autoScrollRow.hidden = true;
          applySkin("neutral", getSystemTheme());
          showStatePanel("Open a ChatGPT, Claude, or Gemini conversation tab first.", "empty");
          return;
        }
        expectedUrl = idRaw.url;
        liveConversationId = idRaw.conversationId;
        const cached = await loadCachedExtraction(expectedUrl, liveConversationId);
        if (seq !== activeExtractSeq) return;
        if (cached) {
          // Only trust generic titles when a DOM/path conversationId confirms identity.
          const titleMatches =
            liveConversationId !== null ||
            (!isGenericTitle(cached.data.title) &&
              !isGenericTitle(idRaw.title) &&
              cached.data.title.trim().toLowerCase() === idRaw.title.trim().toLowerCase());
          const cleaned = titleMatches ? cleanupMessages(cached.data.messages) : [];
          if (titleMatches && (cleaned.length > 0 || cached.data.artifacts.length > 0)) {
            applySkin(livePlatform.id, cached.theme);
            const validIds = new Set(cleaned.map((m) => m.index));
            const restoredSelection =
              cached.selectedIndexes !== null
                ? new Set(cached.selectedIndexes.filter((idx) => validIds.has(idx)))
                : validIds;
            applyExtraction(cached.data, cleaned, restoredSelection, liveConversationId, true);
            return;
          }
        }
      }
      clearExtractionState();
      showStatePanel("", "empty", {
        label: "Scan chat",
        primary: true,
      });
      return;
    }

    const requestId = `${Date.now()}-${seq}`;
    activeTabId = tab.id;
    activeRequestId = requestId;
    // Encode requestId in port name so a delayed disconnect from an older scan cannot cancel a newer one.
    activePort = chrome.tabs.connect(tab.id, { name: `${EXTRACT_PORT_NAME}:${requestId}` });
    activePort.onDisconnect.addListener(() => {
      // Consume lastError when the tab has no content script yet.
      void chrome.runtime.lastError;
    });

    const request: ExtractRequest = {
      type: "EXTRACT",
      requestId,
      autoScroll: els.autoScrollToggle.checked,
      expectedUrl,
    };

    let rawResponse: unknown;
    try {
      rawResponse = await chrome.tabs.sendMessage(tab.id, request);
    } catch (err) {
      if (seq !== activeExtractSeq) return;
      clearExtractionState();
      const msg = err instanceof Error ? err.message : String(err);
      const formatted = formatConnectionError(msg);
      showStatePanel(formatted.text, formatted.tone, retryAction(formatted.retryable));
      return;
    }

    if (seq !== activeExtractSeq) return;
    if (!isExtractResponse(rawResponse)) {
      clearExtractionState();
      showStatePanel("Unexpected response from this tab. Reload it and try again.", "error", {
        label: "Retry",
      });
      return;
    }
    if (!rawResponse.ok) {
      clearExtractionState();
      showStatePanel(rawResponse.error, rawResponse.cancelled ? "empty" : "error", {
        label: rawResponse.cancelled ? "Scan again" : "Retry",
      });
      return;
    }

    const cleaned = cleanupMessages(rawResponse.data.messages);
    if (cleaned.length === 0 && rawResponse.data.artifacts.length === 0) {
      clearExtractionState();
      showStatePanel(
        "No messages found on this page. Open a conversation with messages, or reload this tab and try again.",
        "empty",
        { label: "Scan again" },
      );
      return;
    }

    applySkin(platform.id, rawResponse.theme);
    const selected = new Set(cleaned.map((m) => m.index));
    const resolvedConversationId = rawResponse.conversationId ?? liveConversationId;
    applyExtraction(rawResponse.data, cleaned, selected, resolvedConversationId, false);

    if (state.extractionHasStaticSecrets) {
      setStatus("Not cached because a possible secret was detected.");
    } else {
      const cacheErr = await saveCachedExtraction(
        rawResponse.data,
        rawResponse.theme,
        selected,
        resolvedConversationId,
      );
      if (cacheErr && seq === activeExtractSeq) {
        setStatus(`Could not cache this scan: ${cacheErr}`, "error");
      }
    }
  } catch (err) {
    if (seq !== activeExtractSeq) return;
    clearExtractionState();
    const detail = err instanceof Error ? err.message : String(err);
    showStatePanel(`Could not read this chat: ${detail}`, "error", { label: "Retry" });
  } finally {
    if (seq === activeExtractSeq) {
      disconnectActivePort();
      activeRequestId = null;
      activeTabId = null;
      setScanningUi(false);
      if (state.extraction) {
        renderMetaAndButtons();
      }
    }
  }
}

async function persistSelectionIfAllowed(): Promise<void> {
  if (!state.extraction || state.extractionHasStaticSecrets) return;
  await saveCachedSelection(state.extraction.url, state.selectedIndexes, state.conversationId);
}

async function handleCopy(formatId: ExportFormat["id"], button: HTMLButtonElement): Promise<void> {
  const doc = buildCurrentDocument();
  if (!doc) return;
  const result = await copyExport(doc, formatId);
  if (!result.ok) {
    setStatus(result.error, "error");
    return;
  }
  flashButtonConfirmed(button);
  setStatus(`Copied ${result.label} (${result.charCount.toLocaleString()} chars).`);
}

async function handleDownload(
  formatId: ExportFormat["id"],
  button: HTMLButtonElement,
): Promise<void> {
  const doc = buildCurrentDocument();
  if (!doc) return;
  const result = await downloadExport(doc, formatId);
  if (!result.ok) {
    setStatus(result.error, "error");
    return;
  }
  flashButtonConfirmed(button);
  setStatus(
    result.usedBlob
      ? `Large export started: ${result.filename}. Keep popup open until Save finishes.`
      : `Download started: ${result.filename}.`,
  );
}

function parseLastNInput(): number | null {
  const raw = els.lastNInput.value.trim();
  if (!POSITIVE_INT_REGEX.test(raw)) return null;
  const count = Number(raw);
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

function handleInstructionsSaveResult(status: "saved" | "blocked-secret"): void {
  if (status === "blocked-secret") {
    setStatus("Instructions not saved to disk because a possible secret was detected.", "error");
  }
}

function wireEvents(): void {
  els.refreshBtn.addEventListener("click", () => {
    if (state.isScanning) {
      cancelActiveScan();
    } else {
      void extractFromActiveTab("scan");
    }
  });

  els.retryBtn.addEventListener("click", () => {
    void extractFromActiveTab("scan");
  });

  els.autoScrollToggle.addEventListener("change", () => {
    void savePreference(STORAGE_KEYS.autoScroll, els.autoScrollToggle.checked).catch(
      (err: unknown) =>
        setStatus(
          `Could not save setting: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        ),
    );
    const label = els.autoScrollToggle.checked ? "Auto-scroll on" : "Auto-scroll off";
    setStatus(state.extraction ? `${label}. Click Refresh to re-scan.` : label);
  });

  els.turnsList.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.classList.contains("turn-check")) return;
    const index = Number(target.dataset.index);
    if (!Number.isInteger(index) || index <= 0) return;
    if (target.checked) {
      state.selectedIndexes.add(index);
    } else {
      state.selectedIndexes.delete(index);
    }
    renderMetaAndButtons();
    void persistSelectionIfAllowed();
  });

  els.selectAllBtn.addEventListener("click", () => {
    state.selectedIndexes = new Set(state.cleanedMessages.map((m) => m.index));
    renderTurnsList();
    renderMetaAndButtons();
    void persistSelectionIfAllowed();
  });

  els.selectLastBtn.addEventListener("click", () => {
    const count = parseLastNInput();
    if (count === null) {
      setStatus("Enter a number of 1 or more.", "error");
      return;
    }
    els.lastNInput.value = String(count);
    void savePreference(STORAGE_KEYS.lastN, count).catch(() => undefined);
    const kept = selectLastNMessages(state.cleanedMessages, count);
    state.selectedIndexes = new Set(kept.map((m) => m.index));
    renderTurnsList();
    renderMetaAndButtons();
    void persistSelectionIfAllowed();
    setStatus(`Selected last ${kept.length} ${kept.length === 1 ? "message" : "messages"}.`);
  });

  els.lastNInput.addEventListener("change", () => {
    const count = parseLastNInput();
    if (count !== null) {
      els.lastNInput.value = String(count);
      void savePreference(STORAGE_KEYS.lastN, count).catch(() => undefined);
    } else {
      setStatus("Enter a number of 1 or more.", "error");
    }
  });

  els.instructionsInput.addEventListener("input", () => {
    state.instructions = els.instructionsInput.value;
    renderMetaAndButtons();
    scheduleSaveInstructions(els.instructionsInput.value, {
      onBlocked: () => handleInstructionsSaveResult("blocked-secret"),
      onError: (msg) => setStatus(`Could not save instructions: ${msg}`, "error"),
    });
  });

  els.instructionsInput.addEventListener("change", () => {
    void saveInstructions(els.instructionsInput.value)
      .then(handleInstructionsSaveResult)
      .catch((err: unknown) =>
        setStatus(
          `Could not save instructions: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        ),
      );
  });

  els.resetInstructionsBtn.addEventListener("click", () => {
    els.instructionsInput.value = DEFAULT_HANDOFF_INSTRUCTION;
    state.instructions = DEFAULT_HANDOFF_INSTRUCTION;
    renderMetaAndButtons();
    void saveInstructions(DEFAULT_HANDOFF_INSTRUCTION)
      .then(handleInstructionsSaveResult)
      .catch((err: unknown) =>
        setStatus(
          `Could not save instructions: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        ),
      );
    setStatus("Restored default instructions.");
  });

  els.downloadJsonBtn.addEventListener("click", () => {
    void handleDownload("json", els.downloadJsonBtn);
  });
  els.copyJsonBtn.addEventListener("click", () => {
    void handleCopy("json", els.copyJsonBtn);
  });
  els.downloadMdBtn.addEventListener("click", () => {
    void handleDownload("md", els.downloadMdBtn);
  });
  els.copyMdBtn.addEventListener("click", () => {
    void handleCopy("md", els.copyMdBtn);
  });

  window.addEventListener("pagehide", () => {
    // Flush instruction edits without persisting secrets if popup closes within the debounce window.
    if (!hasAnySecretInText(els.instructionsInput.value)) {
      void saveInstructions(els.instructionsInput.value).catch(() => undefined);
    }
  });
}

async function init(): Promise<void> {
  applySkin("neutral", getSystemTheme());
  wireEvents();
  const prefs = await loadSavedPreferences();
  state.instructions = prefs.instructions;
  els.instructionsInput.value = prefs.instructions;
  if (prefs.autoScroll !== null) {
    els.autoScrollToggle.checked = prefs.autoScroll;
  }
  if (prefs.lastN !== null) {
    els.lastNInput.value = String(prefs.lastN);
  }
  await extractFromActiveTab("cache-only");
}

void init();
