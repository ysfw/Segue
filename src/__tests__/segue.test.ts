// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HANDOFF_INSTRUCTION,
  buildFilename,
  buildHandoffDocument,
  cleanupMessages,
  estimateTokensFromChars,
  selectLastNMessages,
} from "../core/document";
import { EXPORT_FORMATS, getExportFormat, serializeJson, serializeMarkdown } from "../core/exporters";
import { elementToMarkdown } from "../core/html-to-markdown";
import { buildCodeFence, wrapInlineCode } from "../core/markdown";
import { detectSecrets, scanMessageSecretLabels } from "../core/secrets";
import type { RawExtraction } from "../types/segue";

function parseHtml(html: string): Element {
  const doc = new DOMParser().parseFromString(`<div id="root">${html}</div>`, "text/html");
  return doc.getElementById("root")!;
}

describe("elementToMarkdown", () => {
  it("preserves headings, lists, links, tables, inline code, and skips UI noise", () => {
    const root = parseHtml(`
      <h2>Summary</h2>
      <p>Use <strong>strict </strong>mode with <code>tsc --noEmit</code> and check <a href="https://example.com/a(b)">[docs]</a>.</p>
      <button type="button">Copy</button>
      <span aria-hidden="true">hidden noise</span>
      <div hidden>secret dom</div>
      <span class="cdk-visually-hidden">screen reader text</span>
      <ol start="0">
        <li>Zero item</li>
        <li>Second item<div><ul><li>Nested via div</li></ul></div></li>
      </ol>
      <table>
        <tfoot><tr><td>foot</td><td>end</td></tr></tfoot>
        <thead><tr><th>Key</th><th>Value</th></tr></thead>
        <tbody><tr><td>env</td><td>prod | eu</td></tr></tbody>
      </table>
    `);

    const md = elementToMarkdown(root);
    expect(md).toContain("## Summary");
    expect(md).toContain("**strict** mode");
    expect(md).toContain("`tsc --noEmit`");
    expect(md).toContain("[\\[docs\\]](<https://example.com/a(b)>)");
    expect(md).toContain("0. Zero item");
    expect(md).toContain("   - Nested via div");
    const headerIdx = md.indexOf("| Key | Value |");
    const bodyIdx = md.indexOf("| env | prod \\| eu |");
    const footIdx = md.indexOf("| foot | end |");
    expect(headerIdx).toBeGreaterThan(-1);
    expect(bodyIdx).toBeGreaterThan(headerIdx);
    expect(footIdx).toBeGreaterThan(bodyIdx);
    expect(md).not.toContain("Copy");
    expect(md).not.toContain("hidden noise");
    expect(md).not.toContain("secret dom");
    expect(md).not.toContain("screen reader text");
  });

  it("handles inline backticks, unsafe URLs, images, KaTeX, multiline lists, and shadow DOM", () => {
    const root = parseHtml(`
      <p>Run <code>\`x\`</code> and <a href="javascript:alert(1)">bad</a> and <a href="data:text/html,hi">also bad</a> and <a href="file&#9;:///etc/passwd">file bad</a> and <a href="//evil.example">proto rel</a>.</p>
      <p><a href="https://a.com/>[x](javascript:alert(1))">escape</a></p>
      <p><img alt="dia[gram]" src="javascript:alert(1)" /> <img alt="ok[1]" src="https://example.com/a(b).png" /></p>
      <p><span class="katex"><math><mi>x</mi></math><annotation encoding="application/x-tex">E = mc^2</annotation></span></p>
      <div class="katex-display"><annotation encoding="application/x-tex">a^2 + b^2 = c^2</annotation></div>
      <ul><li>line 1<br />line 2</li></ul>
      <pre data-language="sh">echo hi</pre>
      <pre>~~~md\ntilde fence\n~~~</pre>
    `);
    const host = document.createElement("custom-el");
    host.appendChild(document.createTextNode("   \n  "));
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<p>From shadow</p>`;
    root.appendChild(host);

    const md = elementToMarkdown(root);
    expect(md).toContain(wrapInlineCode("`x`"));
    expect(md).toContain("bad and also bad and file bad and proto rel");
    expect(md).toContain("[escape](<https://a.com/%3E[x](javascript:alert(1))>)");
    expect(md).not.toContain("data:text/html");
    expect(md).not.toContain("file:");
    expect(md).not.toContain("//evil.example");
    expect(md).toContain("[Image: dia\\[gram\\]]");
    expect(md).toContain("![ok\\[1\\]](<https://example.com/a(b).png>)");
    expect(md).toContain("$E = mc^2$");
    expect(md).toContain("$$\na^2 + b^2 = c^2\n$$");
    expect(md).toContain("- line 1\n  line 2");
    expect(md).toContain("```sh\necho hi\n```");
    expect(md).toContain("From shadow");
  });

  it("extracts code language tags and widens fences for nested backticks", () => {
    const root = parseHtml(`
      <pre><div><span>markdown</span><button>Copy code</button></div><code class="language-markdown">Example:\n\`\`\`ts\nconst x = 1;\n\`\`\`\n</code></pre>
    `);

    const md = elementToMarkdown(root);
    expect(md).toContain("````markdown");
    expect(md).toContain("```ts");
    expect(md).toContain("const x = 1;");
    expect(md).not.toContain("Copy code");
    expect(md.endsWith("````")).toBe(true);
  });

  it("uses longer outer fences and shortest inline backtick delimiters", () => {
    expect(buildCodeFence("plain")).toBe("```");
    expect(buildCodeFence("has ``` inside")).toBe("````");
    expect(wrapInlineCode("a`b")).toBe("``a`b``");
    expect(wrapInlineCode("`a`")).toBe("`` `a` ``");
  });
});

describe("core document, secrets, and exporters", () => {
  it("cleans whitespace, removes empty turns and consecutive duplicates, and re-indexes", () => {
    const cleaned = cleanupMessages([
      { index: 1, role: "user", content: "  \u200bHello\r\nworld  " },
      { index: 2, role: "user", content: "Hello\nworld" },
      { index: 3, role: "assistant", content: "   " },
      { index: 4, role: "assistant", content: "Done." },
    ]);

    expect(cleaned).toEqual([
      { index: 1, role: "user", content: "Hello\nworld" },
      { index: 2, role: "assistant", content: "Done." },
    ]);
  });

  it("preserves repeated turns that become adjacent after filtering and tracks trimmed metadata", () => {
    const raw: RawExtraction = {
      source: "chatgpt",
      title: "Repeat test",
      url: "https://chatgpt.com/c/1",
      completeHistory: true,
      warnings: [],
      attachments: [],
      artifacts: [],
      messages: [
        { index: 1, role: "user", content: "continue" },
        { index: 2, role: "assistant", content: "part 1" },
        { index: 3, role: "user", content: "continue" },
      ],
    };

    const doc = buildHandoffDocument(
      raw,
      [raw.messages[0]!, raw.messages[2]!],
      3,
      "",
      new Date("2026-12-29T11:00:00.000Z"),
    );

    expect(doc.trimmed).toBe(true);
    expect(doc.captured_message_count).toBe(3);
    expect(doc.message_count).toBe(2);
    expect(doc.messages.map((m) => m.content)).toEqual(["continue", "continue"]);
  });

  it("warns when message content contains colliding Markdown delimiter headings", () => {
    const raw: RawExtraction = {
      source: "claude",
      title: "Delimiter test",
      url: "https://claude.ai/chat/1",
      completeHistory: true,
      warnings: [],
      attachments: [],
      artifacts: [],
      messages: [{ index: 1, role: "assistant", content: "### [2] User\nquoted text" }],
    };
    const doc = buildHandoffDocument(raw, raw.messages, 1, "");
    expect(doc.warnings.some((w) => w.includes("collid") || w.includes("Markdown headings"))).toBe(
      true,
    );
  });

  it("selects last N messages safely", () => {
    const messages = [
      { index: 1, role: "user" as const, content: "one" },
      { index: 2, role: "assistant" as const, content: "two" },
      { index: 3, role: "user" as const, content: "three" },
    ];

    expect(selectLastNMessages(messages, 2).map((m) => m.index)).toEqual([2, 3]);
    expect(selectLastNMessages(messages, 10)).toHaveLength(3);
    expect(selectLastNMessages(messages, 0)).toEqual([]);
  });

  it("detects expanded secret formats across messages, artifacts, titles, and metadata", () => {
    const openaiKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234"].join("-");
    const anthropicKey = ["sk", "ant", "abcdefghijklmnopqrstuvwxyz1234"].join("-");
    const ghPat = ["github", "pat", "11AAAAAA0000BBBBBBBB1111CCCC"].join("_");
    const awsTemp = ["ASIA", "IOSFODNN7EXAMPLE"].join("");
    const stripeLive = ["sk", "live", "1234567890abcdefghijklmn"].join("_");
    const pgpBlock = `-----BEGIN ${"PGP PRIVATE"} KEY BLOCK-----`;
    const encKey = `-----BEGIN ${"ENCRYPTED"} PRIVATE KEY-----`;

    const findings = detectSecrets({
      messages: [
        { index: 2, role: "user", content: `${openaiKey} ${ghPat} ${awsTemp}` },
        { index: 5, role: "assistant", content: `${stripeLive}\n${pgpBlock}\n${encKey}` },
      ],
      artifacts: [
        { title: `leak-${anthropicKey}`, kind: "canvas", content: `also ${ghPat}` },
      ],
      warnings: [`Skipped embedded artifact ${openaiKey}`],
      url: `https://example.com/?k=${openaiKey}`,
      title: "safe",
      instructions: `remember ${awsTemp}`,
      attachments: [{ name: `${stripeLive}.env`, note: "re-attach manually if needed" }],
    });

    expect(findings.some((f) => f.scope === "message" && f.label === "OpenAI API key" && f.messageIndexes.includes(2))).toBe(true);
    expect(findings.some((f) => f.scope === "message" && f.label === "GitHub token")).toBe(true);
    expect(findings.some((f) => f.scope === "message" && f.label === "AWS access key")).toBe(true);
    expect(findings.some((f) => f.scope === "message" && f.label === "Stripe live key" && f.messageIndexes.includes(5))).toBe(true);
    expect(findings.some((f) => f.scope === "message" && f.label === "Private key block")).toBe(true);
    expect(findings.some((f) => f.scope === "artifact" && f.label === "Anthropic API key" && f.artifactTitles.includes("redacted title"))).toBe(true);
    expect(findings.some((f) => f.scope === "artifact" && f.label === "GitHub token" && f.artifactTitles.includes("redacted title"))).toBe(true);
    expect(findings.some((f) => f.scope === "metadata" && f.metadataFields.includes("url"))).toBe(true);
    expect(findings.some((f) => f.scope === "metadata" && f.metadataFields.includes("instructions"))).toBe(true);
    expect(findings.some((f) => f.scope === "metadata" && f.metadataFields.includes("attachments"))).toBe(true);
    expect(findings.some((f) => f.scope === "metadata" && f.metadataFields.includes("warnings"))).toBe(true);

    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(openaiKey);
    expect(serialized).not.toContain(anthropicKey);
    expect(serialized).not.toContain(stripeLive);

    const perMsg = scanMessageSecretLabels([{ index: 9, role: "user", content: ghPat }]);
    expect(perMsg.get(9)).toEqual(["GitHub token"]);
  });

  it("builds safe Unicode filenames, stripping control/bidi chars and slicing by code point", () => {
    expect(buildFilename("Auth Refactor Debugging", "json")).toBe(
      "Auth Refactor Debugging Segue.json",
    );
    expect(buildFilename("Chapter 4: IPv4 / CIDR?", "md")).toBe(
      "Chapter 4 IPv4 CIDR Segue.md",
    );
    expect(buildFilename("مراجعة المشروع", "md")).toBe("مراجعة المشروع Segue.md");
    expect(buildFilename("bad\u202ename\u007f", "md")).toBe("bad name Segue.md");
    const emojiTitle = "😀".repeat(90);
    const emojiFilename = buildFilename(emojiTitle, "json");
    expect(new TextEncoder().encode(emojiFilename).length).toBeLessThanOrEqual(220);
    const secretTitle = `leak ${["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234"].join("-")}`;
    expect(buildFilename(secretTitle, "md")).toBe("Segue.md");
    expect(buildFilename("CON", "json")).toBe("_CON Segue.json");
    expect(buildFilename("New chat", "md")).toBe("Segue.md");
    expect(buildFilename("", "json")).toBe("Segue.json");
  });

  it("serializes JSON and Markdown with escaping, CRLF normalization, and artifact-only mode", () => {
    const raw: RawExtraction = {
      source: "claude",
      title: "Auth\u2028refactor\u2029title",
      url: "https://claude.ai/chat/123",
      completeHistory: false,
      warnings: ["Page is scrolled down; older messages may not be loaded."],
      attachments: [{ name: "bad`file\nname.pdf", note: "re-attach manually if needed" }],
      artifacts: [
        {
          title: "notes.md\nline2",
          kind: "artifact",
          language: "markdown",
          content: "```js\nconsole.log(1)\n```",
        },
      ],
      messages: [],
    };

    const doc = buildHandoffDocument(
      raw,
      [],
      0,
      "line1\r\nline2",
      new Date("2026-12-29T11:00:00.000Z"),
    );

    expect(doc.schema_version).toBe("1.0");
    expect(doc.trimmed).toBe(false);
    expect(doc.captured_message_count).toBe(0);
    expect(doc.estimated_tokens).toBeGreaterThan(0);
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(EXPORT_FORMATS.map((f) => f.id)).toEqual(["json", "md"]);
    expect(getExportFormat("json").serialize(doc)).toBe(serializeJson(doc));

    const md = serializeMarkdown(doc);
    expect(md).toContain("source: claude");
    expect(md).toContain("trimmed: false");
    expect(md).toContain("captured_message_count: 0");
    expect(md).toContain("estimated_tokens:");
    expect(md).toContain("\\u2028");
    expect(md).toContain("\\u2029");
    expect(md).toContain("> line1\n> line2");
    expect(md).toContain("``bad`file name.pdf``");
    expect(md).toContain("### notes.md line2 (artifact)");
    expect(md).toContain("````markdown");
    expect(md).not.toContain("## Conversation");

    const withDefault = buildHandoffDocument(raw, [], 0, "");
    expect(withDefault.handoff_instructions).toBe(DEFAULT_HANDOFF_INSTRUCTION);
  });
});
