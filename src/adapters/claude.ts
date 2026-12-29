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

const SELECTORS = {
  turn: [
    "[data-testid='user-message'], [data-is-streaming], .font-claude-message, .font-claude-response",
    "[data-test-render-count] [data-testid='user-message'], [data-test-render-count] .font-claude-message",
  ],
  userMarker: "[data-testid='user-message']",
  content: [
    ".font-claude-response",
    ".font-claude-message",
    ".standard-markdown",
    ".prose",
    "[data-testid='user-message']",
  ],
  attachments: [
    ...BASE_ATTACHMENT_SELECTORS,
    "[data-testid*='file']",
    "[data-testid*='attachment']",
  ],
  artifactPanel: [
    "[data-testid='artifact-view']",
    "[data-testid='artifacts-panel']",
    "[aria-label*='Artifact' i]",
    "aside[class*='artifact' i]",
  ],
  artifactTitle: ["h1", "h2", "[data-testid*='artifact-title']", "header span"],
  // Put textarea before iframe so editable artifact text wins over a preview iframe.
  artifactBody: ["pre code", ".standard-markdown", ".prose", "textarea", "iframe"],
  streaming: "[data-is-streaming='true']",
} as const;

const ARTIFACT_PANEL_COMBINED = SELECTORS.artifactPanel.join(", ");

function detectClaudeRole(el: Element): HandoffMessage["role"] {
  if (el.matches(SELECTORS.userMarker) || el.querySelector(SELECTORS.userMarker)) {
    return "user";
  }
  return "assistant";
}

export const claudeAdapter: SiteAdapter = {
  id: "claude",

  findScrollRoot(doc) {
    const firstMsg = queryFirstMatching(doc, SELECTORS.turn)[0] ?? null;
    return findScrollableAncestor(firstMsg, doc);
  },

  isStreaming(doc) {
    return doc.querySelector(SELECTORS.streaming) !== null;
  },

  getConversationId(doc) {
    const match = doc.defaultView?.location.pathname.match(/^\/chat\/([^/?#]+)/);
    return match?.[1] ?? null;
  },

  extract(doc, url) {
    const rawTurns = queryFirstMatching(doc, SELECTORS.turn);
    // Exclude open Artifact panel contents so they aren't duplicated as chat turns.
    const turnEls = rawTurns.filter((el) => !el.closest(ARTIFACT_PANEL_COMBINED));
    const messages: Array<{ role: HandoffMessage["role"]; content: string }> = [];
    const attachmentRoots = new Set<Element>();

    for (const el of turnEls) {
      const role = detectClaudeRole(el);
      attachmentRoots.add(el.closest("[data-test-render-count]") ?? el);
      const content =
        role === "user"
          ? elementToMarkdown(
              el.matches(SELECTORS.userMarker) ? el : (el.querySelector(SELECTORS.userMarker) ?? el),
            )
          : (() => {
              const blocks = queryFirstMatching(el, SELECTORS.content);
              if (blocks.length === 0) return elementToMarkdown(el);
              return blocks
                .map((block) => elementToMarkdown(block))
                .filter(Boolean)
                .join("\n\n");
            })();
      messages.push({ role, content });
    }

    const { artifacts, panelWarnings } = readOpenPanels(doc, {
      kind: "artifact",
      defaultTitle: "Open Artifact",
      panelSelectors: SELECTORS.artifactPanel,
      titleSelectors: SELECTORS.artifactTitle,
      bodySelectors: SELECTORS.artifactBody,
      convertBody: (bodyEl) => readCodeOrRichBody(bodyEl, (node) => elementToMarkdown(node)),
      detectLanguage: detectCodeLanguageFromAttr,
    });

    return {
      source: "claude",
      title: cleanDocumentTitle(doc.title, "claude"),
      url,
      attachments: extractAttachments(Array.from(attachmentRoots), SELECTORS.attachments),
      artifacts,
      panelWarnings,
      messages: reindexMessages(messages),
    };
  },
};
