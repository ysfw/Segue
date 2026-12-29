import { CODE_LANG_CLASS_REGEX, normalizeCodeLanguage } from "../core/markdown";
import { hasAnySecretInText } from "../core/secrets";
import { UNTITLED_CONVERSATION, getPlatform, type SourcePlatform } from "../platforms";
import type {
  HandoffArtifact,
  HandoffAttachment,
  HandoffMessage,
  MessageRole,
  PartialExtraction,
} from "../types/segue";

const ATTACHMENT_NOTE = "re-attach manually if needed";
const SCROLL_SLACK_PX = 4;
const MAX_ATTACHMENT_NAME_LEN = 140;
const FILENAME_EXT_REGEX = /\.[a-zA-Z0-9]{1,8}$/;
const TRAILING_SIZE_SUFFIX_REGEX = /\s+\d+(?:[.,]\d+)?\s*(?:B|KB|MB|GB|KiB|MiB|GiB)$/i;
const USER_ROLE_REGEX = /\b(?:user|human)\b/i;
const ASSISTANT_ROLE_REGEX = /\b(?:assistant|model|bot)\b/i;

const IGNORED_ATTACHMENT_LABELS = new Set([
  "copy",
  "edit",
  "retry",
  "share",
  "remove",
  "delete",
  "download",
  "open",
  "close",
  "good response",
  "bad response",
  "regenerate",
]);

export const BASE_ATTACHMENT_SELECTORS = ["a[download]", "[data-filename]"] as const;

export interface ExtractionResult extends PartialExtraction {
  panelWarnings: string[];
}

export interface SiteAdapter {
  readonly id: SourcePlatform;
  extract(doc: Document, url: string): ExtractionResult;
  findScrollRoot(doc: Document): HTMLElement | null;
  getConversationId?(doc: Document): string | null;
  isStreaming?(doc: Document): boolean;
}

export interface PanelReadConfig {
  kind: HandoffArtifact["kind"];
  defaultTitle: string;
  panelSelectors: ReadonlyArray<string>;
  titleSelectors: ReadonlyArray<string>;
  bodySelectors: ReadonlyArray<string>;
  deep?: boolean;
  convertBody(el: Element): string;
  detectLanguage?(bodyEl: Element): string | undefined;
}

function isShadowRootNode(node: Node): node is ShadowRoot {
  // nodeType check avoids instanceof ShadowRoot failures across jsdom/iframe realms.
  return node.nodeType === 11 && "host" in node;
}

function getParentCrossingShadow(el: Element): Element | null {
  let parent: Node | null = el.parentNode;
  while (parent) {
    if (isShadowRootNode(parent)) {
      return parent.host;
    }
    if (parent.nodeType === 1) {
      return parent as Element;
    }
    parent = parent.parentNode;
  }
  return null;
}

/** Deduplicate and drop elements nested inside another match across shadow roots. */
export function filterOutNested(elements: ReadonlyArray<Element>): Element[] {
  const uniqueSet = new Set(elements);
  const results: Element[] = [];
  for (const el of uniqueSet) {
    let nested = false;
    let ancestor = getParentCrossingShadow(el);
    while (ancestor) {
      if (uniqueSet.has(ancestor)) {
        nested = true;
        break;
      }
      ancestor = getParentCrossingShadow(ancestor);
    }
    if (!nested) {
      results.push(el);
    }
  }
  return results;
}

export function queryAllDeep(root: ParentNode, selector: string): Element[] {
  const results: Element[] = [];
  const visit = (node: ParentNode): void => {
    results.push(...Array.from(node.querySelectorAll(selector)));
    for (const el of Array.from(node.querySelectorAll("*"))) {
      if (el.shadowRoot) {
        visit(el.shadowRoot);
      }
    }
  };
  visit(root);
  return filterOutNested(results);
}

/** Return the first selector in order that produces non-empty matches. */
export function queryFirstMatching(
  root: ParentNode,
  selectors: ReadonlyArray<string>,
  deep = false,
): Element[] {
  for (const selector of selectors) {
    const matches = deep
      ? queryAllDeep(root, selector)
      : filterOutNested(Array.from(root.querySelectorAll(selector)));
    if (matches.length > 0) {
      return matches;
    }
  }
  return [];
}

/** Strip the platform suffix from `document.title`, falling back on generic titles. */
export function cleanDocumentTitle(rawTitle: string, source: SourcePlatform): string {
  const platform = getPlatform(source);
  const cleaned = rawTitle.trim().replace(platform.titleSuffixPattern, "").trim();
  const lower = cleaned.toLowerCase();
  if (!cleaned || platform.genericTitles.includes(lower)) {
    return UNTITLED_CONVERSATION;
  }
  return cleaned;
}

function cleanAttachmentName(raw: string, allowExtensionless: boolean): string | null {
  const collapsed = raw.replace(/\s+/g, " ").trim().replace(TRAILING_SIZE_SUFFIX_REGEX, "").trim();
  if (!collapsed || collapsed.length > MAX_ATTACHMENT_NAME_LEN) return null;
  if (IGNORED_ATTACHMENT_LABELS.has(collapsed.toLowerCase())) return null;
  // Only allow extensionless names from explicit file attrs so random UI badges don't pass as files.
  if (!allowExtensionless && !FILENAME_EXT_REGEX.test(collapsed)) return null;
  return collapsed;
}

/** Extract attachment filenames from chips, links, and explicit file attributes. */
export function extractAttachments(
  containers: ReadonlyArray<Element>,
  selectors: ReadonlyArray<string>,
  deep = false,
): HandoffAttachment[] {
  if (selectors.length === 0) return [];
  const combinedSelector = selectors.join(", ");
  const seen = new Set<string>();
  const attachments: HandoffAttachment[] = [];

  for (const container of containers) {
    const root: ParentNode = deep && container.shadowRoot ? container.shadowRoot : container;
    const matches = deep
      ? queryAllDeep(root, combinedSelector)
      : Array.from(root.querySelectorAll(combinedSelector));
    // Also capture matches in light DOM when container hosts a shadow root.
    if (deep && container.shadowRoot) {
      matches.push(...Array.from(container.querySelectorAll(combinedSelector)));
    }

    for (const el of matches) {
      const explicitAttr = el.getAttribute("data-filename")?.trim() || el.getAttribute("download")?.trim();
      const candidate =
        explicitAttr || el.getAttribute("title")?.trim() || el.textContent || "";
      const cleaned = cleanAttachmentName(candidate, Boolean(explicitAttr));
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push({ name: cleaned, note: ATTACHMENT_NOTE });
    }
  }
  return attachments;
}

export function normalizeRole(raw: string | null | undefined): MessageRole | null {
  if (!raw) return null;
  if (USER_ROLE_REGEX.test(raw)) return "user";
  if (ASSISTANT_ROLE_REGEX.test(raw)) return "assistant";
  return null;
}

export function reindexMessages(
  messages: ReadonlyArray<{ role: MessageRole; content: string }>,
): HandoffMessage[] {
  return messages
    .map((m) => ({ role: m.role, content: m.content.trim() }))
    .filter((m) => m.content.length > 0)
    .map((m, idx) => ({ index: idx + 1, role: m.role, content: m.content }));
}

export function findScrollableAncestor(anchor: Element | null, doc: Document): HTMLElement | null {
  const view = doc.defaultView;
  let current = anchor ? getParentCrossingShadow(anchor) : null;
  while (current && current !== doc.documentElement) {
    const overflowY = view?.getComputedStyle(current).overflowY ?? "";
    const scrollable =
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      current.scrollHeight > current.clientHeight + SCROLL_SLACK_PX;
    if (scrollable) {
      return current as HTMLElement;
    }
    current = getParentCrossingShadow(current);
  }
  return (doc.scrollingElement as HTMLElement | null) ?? doc.documentElement;
}

/** Keep CodeMirror `.cm-line` breaks intact; otherwise convert rich DOM to Markdown. */
export function readCodeOrRichBody(el: Element, convertRich: (node: Element) => string): string {
  if (el.tagName === "TEXTAREA") {
    return (el as HTMLTextAreaElement).value.trim();
  }
  const cmLines = el.classList.contains("cm-content") || el.querySelector(".cm-line")
    ? Array.from(el.querySelectorAll(".cm-line"))
    : [];
  if (cmLines.length > 0) {
    return cmLines.map((line) => line.textContent ?? "").join("\n").trim();
  }
  if (el.tagName === "CODE" || el.tagName === "PRE") {
    return (el.textContent ?? "").trim();
  }
  return convertRich(el);
}

export function detectCodeLanguageFromAttr(bodyEl: Element): string | undefined {
  return (
    bodyEl.getAttribute("class")?.match(CODE_LANG_CLASS_REGEX)?.[1] ??
    bodyEl.getAttribute("data-language") ??
    undefined
  );
}

/** Read side panels (Canvas / Artifacts) and warn when an iframe blocks extraction. */
export function readOpenPanels(
  doc: Document,
  config: PanelReadConfig,
): { artifacts: HandoffArtifact[]; panelWarnings: string[] } {
  const deep = config.deep ?? false;
  const combinedPanelSelector = config.panelSelectors.join(", ");
  const panels = deep
    ? queryAllDeep(doc, combinedPanelSelector)
    : filterOutNested(Array.from(doc.querySelectorAll(combinedPanelSelector)));
  const bodySelector = config.bodySelectors.join(",");
  const artifacts: HandoffArtifact[] = [];
  const panelWarnings: string[] = [];

  for (const panel of panels) {
    const titleEl = queryFirstMatching(panel, config.titleSelectors, deep)[0];
    const title = titleEl?.textContent?.trim() || config.defaultTitle;
    const bodyEl = panel.matches(bodySelector)
      ? panel
      : queryFirstMatching(panel, config.bodySelectors, deep)[0];
    if (!bodyEl) continue;

    if (bodyEl.tagName === "IFRAME") {
      const safeTitle = hasAnySecretInText(title) ? "redacted title" : `"${title}"`;
      panelWarnings.push(
        `Skipped embedded ${config.kind} ${safeTitle} because iframe contents cannot be read directly.`,
      );
      continue;
    }

    const content = config.convertBody(bodyEl).trim();
    if (!content) continue;

    const language = normalizeCodeLanguage(config.detectLanguage?.(bodyEl));
    artifacts.push({
      title,
      kind: config.kind,
      ...(language ? { language } : {}),
      content,
    });
  }

  return { artifacts, panelWarnings };
}
