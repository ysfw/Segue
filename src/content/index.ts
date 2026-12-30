import { findAdapterForUrl } from "../adapters";
import { cleanDocumentTitle } from "../adapters/shared";
import {
  EXTRACT_PORT_NAME,
  isCancelExtractRequest,
  isExtractRequest,
  isIdentityRequest,
  type ExtractResponse,
  type IdentityResponse,
} from "../types/messages";
import { harvestWithAutoScroll } from "./auto-scroll";
import { detectPageTheme } from "./theme";

let activeController: AbortController | null = null;
let activeRequestId: string | null = null;
const cancelledRequestIds = new Set<string>();

function isTrustedExtensionSender(sender: chrome.runtime.MessageSender | undefined): boolean {
  return Boolean(sender && sender.id === chrome.runtime.id && !sender.tab);
}

function cancelActiveHarvest(requestId?: string): void {
  if (requestId) {
    cancelledRequestIds.add(requestId);
    if (cancelledRequestIds.size > 32) {
      const oldest = cancelledRequestIds.values().next().value;
      if (oldest) cancelledRequestIds.delete(oldest);
    }
  }
  if (!activeController) return;
  if (requestId && activeRequestId !== requestId) return;
  activeController.abort();
  activeController = null;
  activeRequestId = null;
}

async function handleExtract(
  requestId: string,
  autoScroll: boolean,
  expectedUrl: string,
): Promise<ExtractResponse> {
  // Abort any previous in-flight harvest so two sweeps never fight over scrollTop.
  cancelActiveHarvest();
  if (cancelledRequestIds.delete(requestId)) {
    return { ok: false, error: "Scan stopped.", cancelled: true };
  }

  const controller = new AbortController();
  activeController = controller;
  activeRequestId = requestId;

  try {
    if (window.location.href !== expectedUrl) {
      return {
        ok: false,
        error: "Conversation URL changed before the scan started. Reopen Segue and try again.",
      };
    }

    const adapter = findAdapterForUrl(window.location.href);
    if (!adapter) {
      return {
        ok: false,
        error: "Unsupported page. Open a conversation on chatgpt.com, claude.ai, or gemini.google.com.",
      };
    }

    const scrollRoot = adapter.findScrollRoot(document);
    const data = await harvestWithAutoScroll({
      scrollRoot,
      autoScroll,
      expectedUrl,
      signal: controller.signal,
      getConversationId: adapter.getConversationId
        ? () => adapter.getConversationId!(document)
        : undefined,
      isStreaming: adapter.isStreaming ? () => adapter.isStreaming!(document) : undefined,
      extractOnce: () => adapter.extract(document, window.location.href),
    });

    if (controller.signal.aborted) {
      return { ok: false, error: "Scan stopped.", cancelled: true };
    }

    return {
      ok: true,
      data,
      theme: detectPageTheme(document),
      conversationId: adapter.getConversationId?.(document) ?? null,
    };
  } catch (err) {
    if (err instanceof Error && err.message === "CANCELLED") {
      return { ok: false, error: "Scan stopped.", cancelled: true };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Scan failed: ${detail}` };
  } finally {
    cancelledRequestIds.delete(requestId);
    if (activeController === controller) {
      activeController = null;
      activeRequestId = null;
    }
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender)) return false;

  if (isIdentityRequest(message)) {
    const adapter = findAdapterForUrl(window.location.href);
    const response: IdentityResponse = {
      ok: true,
      url: window.location.href,
      title: adapter ? cleanDocumentTitle(document.title, adapter.id) : document.title.trim(),
      conversationId: adapter?.getConversationId?.(document) ?? null,
    };
    sendResponse(response);
    return false;
  }
  if (isCancelExtractRequest(message)) {
    cancelActiveHarvest(message.requestId);
    sendResponse({ ok: true });
    return false;
  }
  if (!isExtractRequest(message)) {
    return false;
  }
  handleExtract(message.requestId, message.autoScroll, message.expectedUrl)
    .then(sendResponse)
    .catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      sendResponse({ ok: false, error: `Scan failed: ${detail}` } satisfies ExtractResponse);
    });
  return true;
});

// Stop scrolling only when the owning scan's port disconnects.
chrome.runtime.onConnect.addListener((port) => {
  if (!isTrustedExtensionSender(port.sender)) {
    port.disconnect();
    return;
  }
  const prefix = `${EXTRACT_PORT_NAME}:`;
  if (port.name !== EXTRACT_PORT_NAME && !port.name.startsWith(prefix)) return;
  const portRequestId = port.name.startsWith(prefix) ? port.name.slice(prefix.length) : undefined;
  port.onDisconnect.addListener(() => {
    cancelActiveHarvest(portRequestId || undefined);
  });
});
