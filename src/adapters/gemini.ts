import { elementToMarkdown } from "../core/html-to-markdown";
import type { HandoffMessage } from "../types/segue";
import {
  BASE_ATTACHMENT_SELECTORS,
  cleanDocumentTitle,
  detectCodeLanguageFromAttr,
  extractAttachments,
  findScrollableAncestor,
  queryFirstMatching,
  readCodeOrRichBody,
  readOpenPanels,
  reindexMessages,
  type SiteAdapter,
} from "./shared";

// Gemini uses Angular custom elements and open shadow roots.
const SELECTORS = {
  turn: ["user-query, model-response", "[data-message-author-role]"],
  userTags: new Set(["USER-QUERY"]),
  userContent: [".query-text", ".user-query-bubble-with-background"],
  assistantContent: ["message-content", ".markdown", ".model-response-text"],
  attachments: [
    ...BASE_ATTACHMENT_SELECTORS,
    "[data-test-id*='file']",
    "[data-test-id*='attachment']",
    ".attachment-preview",
  ],
  canvasPanel: ["immersive-editor", "[data-test-id*='immersive']"],
  canvasTitle: ["h1", "h2", "[data-test-id*='title']"],
  canvasBody: [".cm-content", ".ProseMirror", "pre code", "textarea"],
} as const;

function getGeminiRole(el: Element): HandoffMessage["role"] {
  if (SELECTORS.userTags.has(el.tagName)) return "user";
  const attr = el.getAttribute("data-message-author-role")?.toLowerCase();
  if (attr === "user") return "user";
  return "assistant";
}

function getContentNodes(el: Element, role: HandoffMessage["role"]): Element[] {
  const selectors = role === "user" ? SELECTORS.userContent : SELECTORS.assistantContent;
  const root: ParentNode = el.shadowRoot ?? el;
  const matched = queryFirstMatching(root, selectors, true);
  return matched.length > 0 ? matched : [el];
}

export const geminiAdapter: SiteAdapter = {
  id: "gemini",

  findScrollRoot(doc) {
    const firstMsg = queryFirstMatching(doc, SELECTORS.turn, true)[0] ?? null;
    return findScrollableAncestor(firstMsg, doc);
  },

  isStreaming(doc) {
    return (
      doc.querySelector("button[aria-label*='Stop response' i], button[aria-label*='Stop generating' i]") !==
      null
    );
  },

  getConversationId(doc) {
    const match = doc.defaultView?.location.pathname.match(/^\/app\/([^/?#]+)/);
    return match?.[1] ?? null;
  },

  extract(doc, url) {
    const turnEls = queryFirstMatching(doc, SELECTORS.turn, true);
    const messages: Array<{ role: HandoffMessage["role"]; content: string }> = [];

    for (const el of turnEls) {
      const role = getGeminiRole(el);
      const content = getContentNodes(el, role)
        .map((node) => elementToMarkdown(node))
        .filter(Boolean)
        .join("\n\n");
      messages.push({ role, content });
    }

    const { artifacts, panelWarnings } = readOpenPanels(doc, {
      kind: "canvas",
      defaultTitle: "Open Canvas",
      panelSelectors: SELECTORS.canvasPanel,
      titleSelectors: SELECTORS.canvasTitle,
      bodySelectors: SELECTORS.canvasBody,
      deep: true,
      convertBody: (bodyEl) => readCodeOrRichBody(bodyEl, (node) => elementToMarkdown(node)),
      detectLanguage: detectCodeLanguageFromAttr,
    });

    return {
      source: "gemini",
      title: cleanDocumentTitle(doc.title, "gemini"),
      url,
      attachments: extractAttachments(turnEls, SELECTORS.attachments, true),
      artifacts,
      panelWarnings,
      messages: reindexMessages(messages),
    };
  },
};
