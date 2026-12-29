import {
  CODE_LANG_CLASS_REGEX,
  buildCodeFence,
  normalizeCodeLanguage,
  normalizeMarkdownWhitespace,
  wrapInlineCode,
} from "./markdown";

const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "SVG",
  "BUTTON",
  "INPUT",
  "TEXTAREA",
  "SELECT",
]);

const SKIPPED_ROLES = new Set(["button", "toolbar", "menu"]);
const SKIPPED_CLASSES = ["sr-only", "cdk-visually-hidden"];
const SAFE_URL_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const BLOCK_HEADING_REGEX = /^H[1-6]$/;
const STRIP_CTRL_WS_REGEX = /[\s\u0000-\u001f\u007f-\u009f]+/g;

export interface MarkdownConvertOptions {
  /** Checked before class and `data-language` attributes on `<pre>` / `<code>`. */
  detectPreLanguage?: (pre: Element, code: Element | null) => string;
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1;
}

function isTextNode(node: Node): node is Text {
  return node.nodeType === 3;
}

function shouldSkipElement(el: Element): boolean {
  if (SKIPPED_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute("hidden")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (SKIPPED_CLASSES.some((cls) => el.classList.contains(cls))) return true;
  const role = el.getAttribute("role");
  if (role && SKIPPED_ROLES.has(role)) return true;
  if (el.hasAttribute("data-handoff-ignore")) return true;
  return false;
}

function defaultDetectCodeLanguage(pre: Element, code: Element | null): string {
  const candidates = [code?.getAttribute("class") ?? "", pre.getAttribute("class") ?? ""];
  for (const raw of candidates) {
    const match = raw.match(CODE_LANG_CLASS_REGEX);
    const normalized = normalizeCodeLanguage(match?.[1]);
    if (normalized) return normalized;
  }
  return (
    normalizeCodeLanguage(code?.getAttribute("data-language")) ||
    normalizeCodeLanguage(pre.getAttribute("data-language"))
  );
}

function collectCleanText(node: Node): string {
  if (isTextNode(node)) {
    return node.textContent ?? "";
  }
  if (!isElementNode(node) || shouldSkipElement(node)) {
    return "";
  }
  if (node.tagName === "BR") return "\n";
  let out = "";
  const root: ParentNode = node.shadowRoot ?? node;
  for (let child: ChildNode | null = root.firstChild; child; child = child.nextSibling) {
    out += collectCleanText(child);
  }
  return out;
}

function extractPreText(
  pre: Element,
  options: MarkdownConvertOptions,
): { language: string; code: string } {
  const codeEl = pre.querySelector("code");
  const language =
    options.detectPreLanguage?.(pre, codeEl) || defaultDetectCodeLanguage(pre, codeEl);
  const raw = collectCleanText(codeEl ?? pre);
  const code = raw.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  return { language, code };
}

function renderInlineWrapped(
  el: Element,
  marker: string,
  depth: number,
  options: MarkdownConvertOptions,
): string {
  const raw = renderChildren(el, depth, options);
  const leading = raw.match(/^\s+/) ? " " : "";
  const trailing = raw.match(/\s+$/) ? " " : "";
  const core = raw.trim();
  if (!core) return "";
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function isSafeLinkHref(href: string): boolean {
  // Strip all Unicode whitespace and controls before inspecting scheme prefixes.
  const compact = href.replace(STRIP_CTRL_WS_REGEX, "");
  if (!compact || compact.startsWith("#") || compact.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact)) {
    try {
      const protocol = new URL(href.trim()).protocol.toLowerCase();
      return SAFE_URL_SCHEMES.has(protocol);
    } catch {
      return false;
    }
  }
  if (compact.startsWith("/") || compact.startsWith("./") || compact.startsWith("../")) {
    return !compact.split("/", 2)[0]?.includes(":");
  }
  return !compact.includes(":");
}

function formatSafeDestination(href: string): string {
  const cleaned = href
    .replace(/[\r\n]+/g, "")
    .trim()
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
  if (/[()\s]/.test(cleaned)) {
    return `<${cleaned}>`;
  }
  return cleaned;
}

function escapeLinkText(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/([\\[\]])/g, "\\$1");
}

function formatLink(el: Element, depth: number, options: MarkdownConvertOptions): string {
  const raw = renderChildren(el, depth, options);
  const leading = raw.match(/^\s+/) ? " " : "";
  const trailing = raw.match(/\s+$/) ? " " : "";
  const text = raw.trim();
  const href = el.getAttribute("href")?.trim() ?? "";
  if (!text) return "";
  if (!isSafeLinkHref(href)) return `${leading}${text}${trailing}`;
  return `${leading}[${escapeLinkText(text)}](${formatSafeDestination(href)})${trailing}`;
}

function extractNestedLists(
  container: Element,
  depth: number,
  options: MarkdownConvertOptions,
  nestedIndent: string,
): { body: string; nested: string[] } {
  const bodyParts: string[] = [];
  const nested: string[] = [];

  for (let child: ChildNode | null = container.firstChild; child; child = child.nextSibling) {
    if (isElementNode(child) && (child.tagName === "UL" || child.tagName === "OL")) {
      nested.push(renderList(child, depth + 1, options, nestedIndent));
    } else if (
      isElementNode(child) &&
      (child.tagName === "DIV" || child.tagName === "P") &&
      child.querySelector(":scope > ul, :scope > ol")
    ) {
      const inner = extractNestedLists(child, depth, options, nestedIndent);
      if (inner.body.trim()) bodyParts.push(inner.body);
      nested.push(...inner.nested);
    } else {
      bodyParts.push(nodeToMarkdown(child, depth, options));
    }
  }

  return { body: bodyParts.join(""), nested };
}

function renderList(
  listEl: Element,
  depth: number,
  options: MarkdownConvertOptions,
  indent = "",
): string {
  const ordered = listEl.tagName === "OL";
  const rawStart = listEl.getAttribute("start");
  const parsedStart = rawStart !== null ? Number.parseInt(rawStart, 10) : 1;
  let index = Number.isFinite(parsedStart) ? parsedStart : 1;
  const items: string[] = [];

  for (let child = listEl.firstElementChild; child; child = child.nextElementSibling) {
    if (child.tagName !== "LI") continue;
    const prefix = ordered ? `${index++}. ` : "- ";
    const continuationIndent = `${indent}${" ".repeat(prefix.length)}`;
    const { body, nested } = extractNestedLists(child, depth, options, continuationIndent);
    const normalizedBody = body.replace(/\n{3,}/g, "\n\n").trim();
    const indentedBody = normalizedBody
      .split("\n")
      .map((line, i) => (i === 0 || !line ? line : `${continuationIndent}${line}`))
      .join("\n");
    const tail = nested.length > 0 ? `\n${nested.join("\n")}` : "";
    items.push(`${indent}${prefix}${indentedBody}${tail}`);
  }
  return `${items.join("\n")}\n\n`;
}

function collectDirectTableRows(table: Element): Element[] {
  const headRows: Element[] = [];
  const bodyRows: Element[] = [];
  const footRows: Element[] = [];

  const pushRowsFrom = (parent: Element, bucket: Element[]) => {
    for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
      if (child.tagName === "TR" && !shouldSkipElement(child)) {
        bucket.push(child);
      }
    }
  };

  for (let child = table.firstElementChild; child; child = child.nextElementSibling) {
    if (child.tagName === "THEAD") pushRowsFrom(child, headRows);
    else if (child.tagName === "TBODY") pushRowsFrom(child, bodyRows);
    else if (child.tagName === "TFOOT") pushRowsFrom(child, footRows);
    else if (child.tagName === "TR" && !shouldSkipElement(child)) bodyRows.push(child);
  }

  return [...headRows, ...bodyRows, ...footRows];
}

function renderTable(table: Element, options: MarkdownConvertOptions): string {
  const rowEls = collectDirectTableRows(table);
  const rows = rowEls.map((tr) => {
    const cells: string[] = [];
    for (let cell = tr.firstElementChild; cell; cell = cell.nextElementSibling) {
      if ((cell.tagName !== "TH" && cell.tagName !== "TD") || shouldSkipElement(cell)) continue;
      const cellMd = renderChildren(cell, 0, options)
        .trim()
        .replace(/\n+/g, "<br>")
        .replace(/[ \t]+/g, " ")
        .replace(/(?<!\\)\|/g, "\\|")
        .trim();
      cells.push(cellMd);
    }
    return cells;
  });
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  if (width === 0) return "";

  const pad = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
  const [header, ...body] = rows;
  const separator = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  return `${[pad(header ?? []), separator, ...body.map(pad)].join("\n")}\n\n`;
}

function hasMeaningfulLightContent(node: ParentNode): boolean {
  for (let child: ChildNode | null = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) return true;
    if (child.nodeType === 3 && (child.textContent ?? "").trim().length > 0) return true;
  }
  return false;
}

function renderChildren(
  node: ParentNode,
  depth: number,
  options: MarkdownConvertOptions,
): string {
  let out = "";
  const host = node as Element;
  if (hasMeaningfulLightContent(node)) {
    for (let child: ChildNode | null = node.firstChild; child; child = child.nextSibling) {
      out += nodeToMarkdown(child, depth, options);
    }
  } else if (host.shadowRoot) {
    for (let child: ChildNode | null = host.shadowRoot.firstChild; child; child = child.nextSibling) {
      out += nodeToMarkdown(child, depth, options);
    }
  } else {
    for (let child: ChildNode | null = node.firstChild; child; child = child.nextSibling) {
      out += nodeToMarkdown(child, depth, options);
    }
  }
  return out;
}

function renderKatex(el: Element): string | null {
  const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
  const tex = annotation?.textContent?.trim();
  if (!tex) return null;
  const isDisplay =
    el.classList.contains("katex-display") || el.closest(".katex-display") !== null;
  return isDisplay ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
}

function nodeToMarkdown(
  node: Node,
  depth: number,
  options: MarkdownConvertOptions,
): string {
  if (isTextNode(node)) {
    return (node.textContent ?? "").replace(/\s+/g, " ");
  }
  if (!isElementNode(node) || shouldSkipElement(node)) {
    return "";
  }

  // Handle KaTeX before descending so MathML text and TeX annotation are not duplicated.
  if (node.classList.contains("katex") || node.classList.contains("katex-display")) {
    const tex = renderKatex(node);
    if (tex) return tex;
  }

  const tag = node.tagName;
  if (tag === "PRE") {
    const { language, code } = extractPreText(node, options);
    if (!code.trim()) return "";
    const fence = buildCodeFence(code);
    return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
  }
  if (tag === "CODE") {
    return wrapInlineCode(collectCleanText(node).replace(/\s+/g, " "));
  }
  if (tag === "BR") return "\n";
  if (tag === "HR") return "\n\n---\n\n";
  if (tag === "IMG") {
    const alt = node.getAttribute("alt")?.trim() ?? "";
    const src = node.getAttribute("src")?.trim() ?? "";
    if (!alt && !src) return "";
    const safeAlt = escapeLinkText(alt);
    return src && isSafeLinkHref(src)
      ? `![${safeAlt}](${formatSafeDestination(src)})`
      : `[Image: ${safeAlt || "attached"}]`;
  }
  if (BLOCK_HEADING_REGEX.test(tag)) {
    const level = Number(tag[1]);
    const text = renderChildren(node, depth, options).replace(/\s*\n+\s*/g, " ").trim();
    return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "";
  }
  if (tag === "P" || tag === "DIV" || tag === "SECTION" || tag === "ARTICLE") {
    const inner = renderChildren(node, depth, options).trim();
    if (!inner) return "";
    return tag === "P" ? `\n\n${inner}\n\n` : `\n${inner}\n`;
  }
  if (tag === "STRONG" || tag === "B") return renderInlineWrapped(node, "**", depth, options);
  if (tag === "EM" || tag === "I") return renderInlineWrapped(node, "*", depth, options);
  if (tag === "A") return formatLink(node, depth, options);
  if (tag === "BLOCKQUOTE") {
    const inner = renderChildren(node, depth, options).trim();
    if (!inner) return "";
    const quoted = inner
      .split("\n")
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n");
    return `\n\n${quoted}\n\n`;
  }
  if (tag === "UL" || tag === "OL") return `\n\n${renderList(node, depth, options)}`;
  if (tag === "TABLE") return `\n\n${renderTable(node, options)}`;
  return renderChildren(node, depth, options);
}

/** Convert a message DOM node (including open shadow roots) to normalized Markdown. */
export function elementToMarkdown(root: Element, options: MarkdownConvertOptions = {}): string {
  return normalizeMarkdownWhitespace(nodeToMarkdown(root, 0, options));
}
