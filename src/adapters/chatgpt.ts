import { elementToMarkdown } from "../core/html-to-markdown";
import { normalizeCodeLanguage } from "../core/markdown";
import type { HandoffMessage } from "../types/segue";
import {
  BASE_ATTACHMENT_SELECTORS,
  cleanDocumentTitle,
  extractAttachments,
  findScrollableAncestor,
  normalizeRole,
  queryFirstMatching,
  readCodeOrRichBody,
  readOpenPanels,
  reindexMessages,
  type SiteAdapter,
} from "./shared";

const SELECTORS = {
  message: [
    "[data-conversation-role]",
    "[data-message-author-role]",
    "[data-turn]",
    "[data-testid^='conversation-turn-']",
  ],
  content: [".markdown", ".whitespace-pre-wrap", "[data-message-content]"],
  attachments: [
    ...BASE_ATTACHMENT_SELECTORS,
    "[data-testid*='attachment']",
    "[data-testid*='file']",
  ],
  canvasPanel: ["[data-testid='canvas-panel']", "section[aria-label*='Canvas' i]"],
  canvasTitle: ["h1", "h2", "[data-testid*='canvas-title']", "[class*='title']"],
  canvasBody: [".cm-content", ".ProseMirror", "[contenteditable='true']", "pre code", "textarea"],
  streamingStop: "[data-testid='stop-button']",
} as const;

const ROLE_ATTRIBUTES = [
  "data-conversation-role",
  "data-message-author-role",
  "data-turn",
] as const;

const HEADING_TAG_REGEX = /^H[1-6]$/;

const IGNORED_PRE_LABELS = new Set([
  "copy",
  "copied",
  "edit",
  "wrap",
  "unwrap",
  "code",
  "preview",
  "run",
  "expand",
  "collapse",
]);

/** Read the language label ChatGPT renders inside a `<pre>` header before `<code>`. */
function detectChatgptPreLanguage(pre: Element, code: Element | null): string {
  if (code?.getAttribute("class")?.includes("language-")) return "";
  if (code?.getAttribute("data-language")) return "";
  const headerNodes = Array.from(pre.querySelectorAll("div span, div div"));
  for (const el of headerNodes) {
    // Only inspect leaf labels so wrapper divs combining e.g. "typescript" + "Copy" don't concatenate.
    if (el.children.length > 0) continue;
    if (el.closest("button")) continue;
    if (code && (el.contains(code) || code.contains(el))) continue;
    const candidate = normalizeCodeLanguage(el.textContent);
    if (candidate && !IGNORED_PRE_LABELS.has(candidate)) return candidate;
  }
  return "";
}

const MARKDOWN_OPTIONS = {
  detectPreLanguage: detectChatgptPreLanguage,
};

function resolveTurnRole(el: Element): HandoffMessage["role"] | null {
  for (const attr of ROLE_ATTRIBUTES) {
    const direct = normalizeRole(el.getAttribute(attr));
    if (direct) return direct;
  }
  for (const attr of ROLE_ATTRIBUTES) {
    const nested = el.querySelector(`[${attr}]`);
    const role = normalizeRole(nested?.getAttribute(attr));
    if (role) return role;
  }
  return null;
}

export const chatgptAdapter: SiteAdapter = {
  id: "chatgpt",

  findScrollRoot(doc) {
    const firstMsg = queryFirstMatching(doc, SELECTORS.message)[0] ?? null;
    return findScrollableAncestor(firstMsg, doc);
  },

  isStreaming(doc) {
    return doc.querySelector(SELECTORS.streamingStop) !== null;
  },

  getConversationId(doc) {
    // ChatGPT app-shell project views can swap conversations under the same pathname.
    const el =
      doc.querySelector("main [data-chatgpt-conversation-selection-target]") ??
      doc.querySelector("[data-chatgpt-conversation-selection-target]");
    const attr = el?.getAttribute("data-chatgpt-conversation-selection-target")?.trim();
    return attr || null;
  },

  extract(doc, url) {
    const messageEls = queryFirstMatching(doc, SELECTORS.message);
    const messages: Array<{ role: HandoffMessage["role"]; content: string }> = [];
    const attachmentRoots: Element[] = [];

    for (const el of messageEls) {
      const role = resolveTurnRole(el);
      if (!role) continue;

      // App-shell layout puts data-conversation-role on an sr-only heading whose parent holds the message body.
      const isAppShellHeading =
        HEADING_TAG_REGEX.test(el.tagName) && el.hasAttribute("data-conversation-role");
      const container = isAppShellHeading ? (el.parentElement ?? el) : el;
      attachmentRoots.push(container);

      const content = isAppShellHeading
        ? elementToMarkdown(container, MARKDOWN_OPTIONS)
        : (() => {
            const blocks = queryFirstMatching(container, SELECTORS.content);
            if (blocks.length === 0) return elementToMarkdown(container, MARKDOWN_OPTIONS);
            return blocks
              .map((block) => elementToMarkdown(block, MARKDOWN_OPTIONS))
              .filter(Boolean)
              .join("\n\n");
          })();

      messages.push({ role, content });
    }

    const { artifacts, panelWarnings } = readOpenPanels(doc, {
      kind: "canvas",
      defaultTitle: "Open Canvas",
      panelSelectors: SELECTORS.canvasPanel,
      titleSelectors: SELECTORS.canvasTitle,
      bodySelectors: SELECTORS.canvasBody,
      convertBody: (bodyEl) =>
        readCodeOrRichBody(bodyEl, (node) => elementToMarkdown(node, MARKDOWN_OPTIONS)),
      detectLanguage: (bodyEl) => bodyEl.getAttribute("data-language") ?? undefined,
    });

    return {
      source: "chatgpt",
      title: cleanDocumentTitle(doc.title, "chatgpt"),
      url,
      attachments: extractAttachments(attachmentRoots, SELECTORS.attachments),
      artifacts,
      panelWarnings,
      messages: reindexMessages(messages),
    };
  },
};
