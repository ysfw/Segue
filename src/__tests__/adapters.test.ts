// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { findAdapterForUrl } from "../adapters";
import { chatgptAdapter } from "../adapters/chatgpt";
import { claudeAdapter } from "../adapters/claude";
import { geminiAdapter } from "../adapters/gemini";
import {
  cleanDocumentTitle,
  extractAttachments,
  filterOutNested,
  findScrollableAncestor,
  normalizeRole,
  queryAllDeep,
} from "../adapters/shared";
import { harvestWithAutoScroll, mergeHarvestedMessages } from "../content/auto-scroll";
import { detectPageTheme } from "../content/theme";
import { PLATFORMS, detectPlatformFromUrl } from "../platforms";

function makeDoc(title: string, bodyHtml: string): Document {
  return new DOMParser().parseFromString(
    `<!doctype html><html><head><title>${title}</title></head><body>${bodyHtml}</body></html>`,
    "text/html",
  );
}

describe("platforms and manifest parity", () => {
  it("matches exact HTTPS apex hosts and rejects http or subdomains", () => {
    expect(detectPlatformFromUrl("https://chatgpt.com/c/abc")?.id).toBe("chatgpt");
    expect(detectPlatformFromUrl("https://claude.ai/chat/xyz")?.id).toBe("claude");
    expect(detectPlatformFromUrl("https://gemini.google.com/app/123")?.id).toBe("gemini");
    expect(detectPlatformFromUrl("http://chatgpt.com/c/abc")).toBeNull();
    expect(detectPlatformFromUrl("https://evil.chatgpt.com/c/abc")).toBeNull();
    expect(detectPlatformFromUrl("https://example.com")).toBeNull();
    expect(detectPlatformFromUrl("not a url")).toBeNull();
    expect(findAdapterForUrl("https://chatgpt.com/c/abc")?.id).toBe("chatgpt");
    expect(findAdapterForUrl("https://evil.claude.ai/chat/1")).toBeNull();
  });

  it("keeps manifest.json host_permissions and content_scripts aligned with PLATFORMS", () => {
    const manifestPath = resolve(process.cwd(), "public/manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      host_permissions: string[];
      content_scripts: Array<{ matches: string[] }>;
    };
    const expected = PLATFORMS.flatMap((p) => p.hostnames.map((h) => `https://${h}/*`)).sort();
    expect([...manifest.host_permissions].sort()).toEqual(expected);
    expect([...(manifest.content_scripts[0]?.matches ?? [])].sort()).toEqual(expected);
  });
});

describe("shared adapter helpers", () => {
  it("cleans document titles using platform suffix regexes and generic title checks", () => {
    expect(cleanDocumentTitle("Auth refactor - ChatGPT", "chatgpt")).toBe("Auth refactor");
    expect(cleanDocumentTitle("New chat - ChatGPT", "chatgpt")).toBe("Untitled conversation");
    expect(cleanDocumentTitle("ChatGPT", "chatgpt")).toBe("Untitled conversation");
    expect(cleanDocumentTitle("My Claude topic", "claude")).toBe("My Claude topic");
    expect(cleanDocumentTitle("Notes - Google Gemini", "gemini")).toBe("Notes");
  });

  it("normalizes roles with word boundaries and avoids false positives", () => {
    expect(normalizeRole("user")).toBe("user");
    expect(normalizeRole("data-assistant")).toBe("assistant");
    expect(normalizeRole("robot")).toBeNull();
    expect(normalizeRole("modeler")).toBeNull();
  });

  it("filters nested nodes and queries across open shadow DOM boundaries", () => {
    const doc = makeDoc("Test", `<div id="root"></div>`);
    const root = doc.getElementById("root")!;
    const outer = doc.createElement("div");
    outer.className = "match";
    const shadow = outer.attachShadow({ mode: "open" });
    const inner = doc.createElement("span");
    inner.className = "match";
    shadow.appendChild(inner);
    root.appendChild(outer);

    expect(queryAllDeep(root, ".match")).toEqual([outer]);
    expect(filterOutNested([outer, inner])).toEqual([outer]);
  });

  it("extracts attachments with explicit attrs, extensionless names, and light DOM fallback", () => {
    const doc = makeDoc("Test", `<div id="turn"></div>`);
    const turn = doc.getElementById("turn")!;
    const shadow = turn.attachShadow({ mode: "open" });
    shadow.innerHTML = `<a download="Dockerfile" title="">ignored</a>`;
    const lightChip = doc.createElement("span");
    lightChip.setAttribute("data-testid", "file-chip");
    lightChip.setAttribute("title", "");
    lightChip.textContent = "report.pdf 1.2 MB";
    const unrelatedTitle = doc.createElement("span");
    unrelatedTitle.setAttribute("title", "notes.txt");
    turn.append(lightChip, unrelatedTitle);

    const files = extractAttachments(
      [turn],
      ["a[download]", "[data-filename]", "[data-testid*='file']"],
      true,
    );
    expect(files).toEqual([
      { name: "Dockerfile", note: "re-attach manually if needed" },
      { name: "report.pdf", note: "re-attach manually if needed" },
    ]);
  });

  it("finds scrollable ancestors across shadow boundaries", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    Object.defineProperty(scroller, "scrollHeight", { value: 500, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });
    const host = document.createElement("chat-host");
    const shadow = host.attachShadow({ mode: "open" });
    const anchor = document.createElement("div");
    shadow.appendChild(anchor);
    scroller.appendChild(host);
    document.body.appendChild(scroller);
    try {
      expect(findScrollableAncestor(anchor, document)).toBe(scroller);
    } finally {
      scroller.remove();
    }
  });
});

describe("chatgptAdapter", () => {
  it("extracts classic turns, CM6 canvas lines, validated languages, and attachments", () => {
    const doc = makeDoc(
      "JWT debugging - ChatGPT",
      `
        <main>
          <article data-testid="conversation-turn-1">
            <div data-message-author-role="user">
              <div class="whitespace-pre-wrap">Check this config please</div>
              <div data-testid="attachment-chip" title="auth-config.json">auth-config.json</div>
            </div>
          </article>
          <article data-testid="conversation-turn-2">
            <div data-message-author-role="assistant">
              <div class="markdown"><p>Use expiry:</p></div>
              <div class="markdown"><pre><div><span>Wrap</span><span>typescript</span><button>Copy</button></div><code>const ttl = "15m";</code></pre></div>
            </div>
          </article>
        </main>
        <section data-testid="canvas-panel">
          <h2>token.ts</h2>
          <div class="cm-content" data-language="ts;bad"><div class="cm-line">export const A = 1;</div><div class="cm-line">export const B = 2;</div></div>
        </section>
      `,
    );

    const result = chatgptAdapter.extract(doc, "https://chatgpt.com/c/1");
    expect(result.source).toBe("chatgpt");
    expect(result.title).toBe("JWT debugging");
    expect(result.messages[1]?.content).toContain("Use expiry:");
    expect(result.messages[1]?.content).toContain("```typescript\nconst ttl = \"15m\";\n```");
    expect(result.attachments).toEqual([
      { name: "auth-config.json", note: "re-attach manually if needed" },
    ]);
    expect(result.artifacts).toEqual([
      {
        title: "token.ts",
        kind: "canvas",
        content: "export const A = 1;\nexport const B = 2;",
      },
    ]);
  });

  it("extracts app-shell headings (h3/h4) and ignores bare .cm-content outside Canvas", () => {
    const doc = makeDoc(
      "Project chat - ChatGPT",
      `
        <main>
          <div data-turn-key="t-1">
            <div>
              <h3 class="sr-only" data-conversation-role="user">You said:</h3>
              <div>
                <div class="whitespace-pre-wrap">Continue step 2</div>
                <div data-testid="attachment-chip" title="notes.md">notes.md</div>
              </div>
            </div>
            <div>
              <h4 class="sr-only" data-conversation-role="assistant">ChatGPT said:</h4>
              <div><p>Final conclusion.</p><div class="cm-content">inline editor</div></div>
            </div>
          </div>
        </main>
      `,
    );

    const result = chatgptAdapter.extract(doc, "https://chatgpt.com/g/g-p-6b2/c/123");
    expect(result.messages[0]).toEqual({
      index: 1,
      role: "user",
      content: "Continue step 2\n\nnotes.md",
    });
    expect(result.messages[1]?.content).toContain("Final conclusion.");
    expect(result.artifacts).toEqual([]);
  });
});

describe("claudeAdapter", () => {
  it("extracts sibling attachments, prefers textarea over iframe, warns on iframe-only artifacts, and excludes artifact text from turns", () => {
    const doc = makeDoc(
      "Schema design - Claude",
      `
        <div data-test-render-count="1">
          <span data-testid="file-chip" title="schema.sql">schema.sql</span>
          <div data-testid="user-message"><p>Review the migration plan.</p></div>
        </div>
        <div data-test-render-count="1">
          <div data-is-streaming="true">
            <div class="font-claude-response"><div class="standard-markdown"><p>Add an index on <code>user_id</code>.</p></div></div>
          </div>
        </div>
        <aside data-testid="artifact-view">
          <header><span data-testid="artifact-title">migration.sql</span></header>
          <div class="font-claude-message">artifact noise</div>
          <textarea>SELECT 1;</textarea>
          <iframe src="about:blank"></iframe>
        </aside>
        <aside aria-label="Artifact preview">
          <h2>widget.html</h2>
          <iframe src="about:blank"></iframe>
        </aside>
      `,
    );

    expect(claudeAdapter.isStreaming?.(doc)).toBe(true);
    const result = claudeAdapter.extract(doc, "https://claude.ai/chat/2");
    expect(result.messages).toHaveLength(2);
    expect(result.messages.some((m) => m.content.includes("artifact noise"))).toBe(false);
    expect(result.attachments).toEqual([
      { name: "schema.sql", note: "re-attach manually if needed" },
    ]);
    expect(result.artifacts).toEqual([
      { title: "migration.sql", kind: "artifact", content: "SELECT 1;" },
    ]);
    expect(result.panelWarnings).toHaveLength(1);
    expect(result.panelWarnings[0]).toContain("widget.html");

    const secretTitle = `secret-${["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234"].join("-")}`;
    const secretDoc = makeDoc(
      "Secret - Claude",
      `<aside aria-label="Artifact preview"><h2>${secretTitle}</h2><iframe src="about:blank"></iframe></aside>`,
    );
    const secretRes = claudeAdapter.extract(secretDoc, "https://claude.ai/chat/3");
    expect(secretRes.panelWarnings[0]).toContain("redacted title");
    expect(secretRes.panelWarnings[0]).not.toContain("sk-proj-");
  });
});

describe("geminiAdapter", () => {
  it("extracts multi-paragraph shadow prompts and indented CodeMirror Canvas", () => {
    const doc = makeDoc("API migration - Google Gemini", `<main id="chat"></main>`);
    const chat = doc.getElementById("chat")!;

    const userQuery = doc.createElement("user-query");
    const userShadow = userQuery.attachShadow({ mode: "open" });
    userShadow.innerHTML = `
      <div class="query-text"><p>First paragraph.</p><p>Second paragraph.</p></div>
      <div data-test-id="file-chip" title="api-spec.yaml">api-spec.yaml</div>
    `;

    const modelResponse = doc.createElement("model-response");
    const modelShadow = modelResponse.attachShadow({ mode: "open" });
    modelShadow.innerHTML = `<message-content><p>Start with <strong>v2</strong>.</p></message-content>`;

    const canvas = doc.createElement("immersive-editor");
    canvas.innerHTML = `<h2>spec.ts</h2><div class="cm-content"><div class="cm-line">fn() {</div><div class="cm-line">  return 1;</div><div class="cm-line">}</div></div>`;

    chat.append(userQuery, modelResponse, canvas);

    const result = geminiAdapter.extract(doc, "https://gemini.google.com/app/3");
    expect(result.messages[0]?.content).toBe("First paragraph.\n\nSecond paragraph.");
    expect(result.messages[1]?.content).toBe("Start with **v2**.");
    expect(result.attachments).toEqual([
      { name: "api-spec.yaml", note: "re-attach manually if needed" },
    ]);
    expect(result.artifacts).toEqual([
      { title: "spec.ts", kind: "canvas", content: "fn() {\n  return 1;\n}" },
    ]);
  });
});

describe("mergeHarvestedMessages", () => {
  it("deduplicates overlap with zero-width-space drift while preserving repeated turns", () => {
    const first = [
      { index: 1, role: "user" as const, content: "كمل" },
      { index: 2, role: "assistant" as const, content: "part\u200b 1" },
    ];
    const second = [
      { index: 1, role: "assistant" as const, content: "part 1" },
      { index: 2, role: "user" as const, content: "كمل" },
      { index: 3, role: "assistant" as const, content: "part 2" },
    ];

    expect(mergeHarvestedMessages(first, second)).toEqual([
      { index: 1, role: "user", content: "كمل" },
      { index: 2, role: "assistant", content: "part 1" },
      { index: 3, role: "user", content: "كمل" },
      { index: 4, role: "assistant", content: "part 2" },
    ]);
  });
});

describe("harvestWithAutoScroll", () => {
  const expectedUrl = window.location.href;
  const baseMeta = {
    source: "chatgpt" as const,
    title: "Long chat",
    url: expectedUrl,
    attachments: [],
    artifacts: [],
    panelWarnings: [],
  };

  it("warns when scrollRoot is missing under autoScroll or when streaming", async () => {
    const missing = await harvestWithAutoScroll({
      scrollRoot: null,
      autoScroll: true,
      expectedUrl,
      extractOnce: () => ({ ...baseMeta, messages: [{ index: 1, role: "user", content: "hi" }] }),
    });
    expect(missing.completeHistory).toBe(false);
    expect(missing.warnings[0]).toContain("Could not scroll this conversation automatically");

    const container = document.createElement("div");
    Object.defineProperty(container, "scrollTop", { value: 0, writable: true });
    const streaming = await harvestWithAutoScroll({
      scrollRoot: container,
      autoScroll: false,
      expectedUrl,
      isStreaming: () => true,
      extractOnce: () => ({ ...baseMeta, messages: [{ index: 1, role: "user", content: "hi" }] }),
    });
    expect(streaming.warnings.some((w) => w.includes("generating"))).toBe(true);
  });

  it("sweeps past 60 steps without a cap and restores scroll position relative to bottom", async () => {
    vi.useFakeTimers();
    try {
      const container = document.createElement("div");
      let scrollHeight = 30000;
      Object.defineProperty(container, "scrollHeight", { get: () => scrollHeight, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
      let currentTop = 29400; // 600px from bottom
      Object.defineProperty(container, "scrollTop", {
        get: () => currentTop,
        set: (v: number) => {
          currentTop = v;
        },
        configurable: true,
      });

      const pending = harvestWithAutoScroll({
        scrollRoot: container,
        autoScroll: true,
        expectedUrl,
        extractOnce: () => {
          const bucket = Math.floor(currentTop / 420);
          return {
            ...baseMeta,
            messages: [{ index: 1, role: "user" as const, content: `chunk-${bucket}` }],
          };
        },
      });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.completeHistory).toBe(true);
      expect(res.messages[res.messages.length - 1]?.content).toBe("chunk-70");
      expect(currentTop).toBe(29400);

      // Verify relative-to-bottom restore if height grew during sweep.
      scrollHeight = 1800;
      currentTop = 1000; // 800 from bottom
      const growPending = harvestWithAutoScroll({
        scrollRoot: container,
        autoScroll: true,
        expectedUrl,
        extractOnce: () => {
          if (currentTop === 0) scrollHeight = 2000;
          return { ...baseMeta, messages: [{ index: 1, role: "user", content: "g" }] };
        },
      });
      await vi.runAllTimersAsync();
      await growPending;
      expect(currentTop).toBe(1200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops and warns on 16px jitter stall, supports AbortSignal, and aborts on URL change", async () => {
    vi.useFakeTimers();
    try {
      const container = document.createElement("div");
      let height = 2000;
      Object.defineProperty(container, "scrollHeight", { get: () => height, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
      Object.defineProperty(container, "scrollTop", {
        get: () => 0,
        set: () => {
          // Jitter within 16px hysteresis so stall guard must trip.
          height = height === 2000 ? 2010 : 2000;
        },
        configurable: true,
      });

      const stallPending = harvestWithAutoScroll({
        scrollRoot: container,
        autoScroll: true,
        expectedUrl,
        extractOnce: () => ({ ...baseMeta, messages: [{ index: 1, role: "user", content: "top" }] }),
      });
      await vi.runAllTimersAsync();
      const stallRes = await stallPending;
      expect(stallRes.completeHistory).toBe(false);
      expect(stallRes.warnings[0]).toContain("stalled");

      const controller = new AbortController();
      const abortPending = harvestWithAutoScroll({
        scrollRoot: container,
        autoScroll: true,
        expectedUrl,
        signal: controller.signal,
        extractOnce: () => ({ ...baseMeta, messages: [{ index: 1, role: "user", content: "top" }] }),
      });
      const abortAssertion = expect(abortPending).rejects.toThrow("CANCELLED");
      controller.abort();
      await vi.runAllTimersAsync();
      await abortAssertion;

      await expect(
        harvestWithAutoScroll({
          scrollRoot: container,
          autoScroll: true,
          expectedUrl: "https://chatgpt.com/c/other",
          extractOnce: () => ({ ...baseMeta, messages: [] }),
        }),
      ).rejects.toThrow("URL changed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops instead of looping when text mutates without scroll progress, and skips restore on URL change", async () => {
    vi.useFakeTimers();
    try {
      const container = document.createElement("div");
      Object.defineProperty(container, "scrollHeight", { value: 2000, configurable: true });
      Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
      let currentTop = 0;
      const sets: number[] = [];
      Object.defineProperty(container, "scrollTop", {
        get: () => currentTop,
        set: (v: number) => {
          sets.push(v);
        },
        configurable: true,
      });

      let tick = 0;
      const pending = harvestWithAutoScroll({
        scrollRoot: container,
        autoScroll: true,
        expectedUrl,
        extractOnce: () => ({
          ...baseMeta,
          messages: [{ index: 1, role: "user" as const, content: `mutating-${tick++}` }],
        }),
      });
      await vi.runAllTimersAsync();
      const res = await pending;
      expect(res.completeHistory).toBe(false);
      expect(res.warnings.some((w) => w.includes("stalled"))).toBe(true);

      sets.length = 0;
      currentTop = 250;
      let calls = 0;
      const origHref = window.location.href;
      const urlPending = harvestWithAutoScroll({
        scrollRoot: container,
        autoScroll: true,
        expectedUrl,
        extractOnce: () => {
          calls++;
          if (calls === 1) {
            window.history.replaceState({}, "", "/moved");
          }
          return { ...baseMeta, messages: [{ index: 1, role: "user" as const, content: "x" }] };
        },
      });
      await expect(
        Promise.all([vi.runAllTimersAsync(), urlPending]),
      ).rejects.toThrow("URL changed");
      window.history.replaceState({}, "", origHref);
      // Only the initial scroll-to-top call should occur, never a restore after URL changed.
      expect(sets).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("detectPageTheme", () => {
  it("handles classes, CSS Color 4 syntax, and avoids false dark substring matches", () => {
    const notDark = makeDoc("Chat", "<div></div>");
    notDark.documentElement.setAttribute("class", "not-dark");
    expect(detectPageTheme(notDark)).toBe("light");

    const darkDoc = makeDoc("Chat", "<div></div>");
    Object.defineProperty(darkDoc, "defaultView", {
      value: {
        getComputedStyle: () => ({ backgroundColor: "rgb(20 20 20 / 0.9)" }),
        matchMedia: () => ({ matches: false }),
      },
      configurable: true,
    });
    expect(detectPageTheme(darkDoc)).toBe("dark");

    const attrDoc = makeDoc("Chat", "<div></div>");
    attrDoc.documentElement.setAttribute("data-mode", "dark");
    expect(detectPageTheme(attrDoc)).toBe("dark");
  });
});
