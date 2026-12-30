// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STORAGE_KEYS,
  loadCachedExtraction,
  normalizeCacheKey,
  saveCachedExtraction,
  saveCachedSelection,
  saveInstructions,
} from "../popup/storage";
import type { RawExtraction } from "../types/segue";

function makeSampleExtraction(url: string, title = "Sample"): RawExtraction {
  return {
    source: "chatgpt",
    title,
    url,
    completeHistory: true,
    warnings: [],
    attachments: [],
    artifacts: [],
    messages: [{ index: 1, role: "user", content: "hello" }],
  };
}

function installMockChrome(options?: { failSetOnce?: boolean }) {
  const sessionStore: Record<string, unknown> = {};
  const localStore: Record<string, unknown> = {};
  let failedOnce = false;

  const makeArea = (store: Record<string, unknown>, isSession: boolean) => ({
    get: vi.fn(async (keys?: string | string[] | null) => {
      if (keys === undefined || keys === null) return { ...store };
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (Object.hasOwn(store, k)) out[k] = store[k];
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      if (isSession && options?.failSetOnce && !failedOnce) {
        failedOnce = true;
        throw new Error("QUOTA_BYTES quota exceeded");
      }
      Object.assign(store, items);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete store[k];
    }),
  });

  const session = makeArea(sessionStore, true);
  const local = makeArea(localStore, false);
  vi.stubGlobal("chrome", { storage: { session, local } });
  return { sessionStore, localStore, session, local };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("popup storage cache and preferences", () => {
  it("preserves query params, hash, and DOM conversation ID in cache keys", () => {
    expect(normalizeCacheKey("https://chatgpt.com/c/123/?b=2&a=1#frag")).toBe(
      "https://chatgpt.com/c/123?a=1&b=2#frag",
    );
    const chatA = normalizeCacheKey("https://chatgpt.com/g/g-p-6b2", "conv-a");
    const chatB = normalizeCacheKey("https://chatgpt.com/g/g-p-6b2", "conv-b");
    expect(chatA).not.toBe(chatB);
  });

  it("isolates cached extractions for different conversations sharing one URL", async () => {
    installMockChrome();
    const sharedUrl = "https://chatgpt.com/g/g-p-6b2";
    await saveCachedExtraction(makeSampleExtraction(sharedUrl, "Chat A"), "dark", new Set([1]), "conv-a");
    expect(await loadCachedExtraction(sharedUrl, "conv-b")).toBeNull();
    expect((await loadCachedExtraction(sharedUrl, "conv-a"))?.data.title).toBe("Chat A");
  });

  it("clears corrupt cache entries from index, skips orphan selection writes, and preserves empty selection", async () => {
    const { sessionStore } = installMockChrome();
    const url = "https://chatgpt.com/c/abc";
    const key = normalizeCacheKey(url);
    sessionStore[`extraction:${key}`] = { broken: true };
    sessionStore[STORAGE_KEYS.cacheIndex] = [{ key, savedAt: 1 }];

    expect(await loadCachedExtraction(url)).toBeNull();
    expect(Object.hasOwn(sessionStore, `extraction:${key}`)).toBe(false);
    expect(sessionStore[STORAGE_KEYS.cacheIndex]).toEqual([]);

    await saveCachedSelection(url, new Set([1]));
    expect(Object.hasOwn(sessionStore, `selection:${key}`)).toBe(false);

    const err = await saveCachedExtraction(makeSampleExtraction(url), "dark", new Set());
    expect(err).toBeNull();
    const loaded = await loadCachedExtraction(url);
    expect(loaded?.selectedIndexes).toEqual([]);
    expect(loaded?.theme).toBe("dark");
  });

  it("evicts oldest entry and retries when hitting session quota", async () => {
    const { sessionStore } = installMockChrome({ failSetOnce: true });
    const oldUrl = "https://chatgpt.com/c/old";
    const newUrl = "https://chatgpt.com/c/new";
    const oldKey = normalizeCacheKey(oldUrl);
    sessionStore[`extraction:${oldKey}`] = {
      version: 2,
      data: makeSampleExtraction(oldUrl),
      savedAt: 10,
      theme: "light",
    };
    sessionStore[STORAGE_KEYS.cacheIndex] = [{ key: oldKey, savedAt: 10 }];

    const err = await saveCachedExtraction(makeSampleExtraction(newUrl), "light", new Set([1]));
    expect(err).toBeNull();
    expect(Object.hasOwn(sessionStore, `extraction:${oldKey}`)).toBe(false);
    expect(await loadCachedExtraction(newUrl)).not.toBeNull();
  });

  it("blocks persisting handoff instructions containing a possible secret", async () => {
    const { localStore } = installMockChrome();
    const fakeKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234"].join("-");
    expect(await saveInstructions(`Use ${fakeKey}`)).toBe("blocked-secret");
    expect(Object.keys(localStore)).toEqual([]);
    expect(await saveInstructions("Keep replies concise.")).toBe("saved");
    expect(localStore[STORAGE_KEYS.instructions]).toBe("Keep replies concise.");
  });
});

describe("background download worker", () => {
  it("validates sender/MIME, serializes concurrent clicks, and sanitizes reserved/bidi filenames", async () => {
    const sessionStore: Record<string, unknown> = {};
    const messageListeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => boolean | void
    > = [];
    const filenameListeners: Array<
      Parameters<typeof chrome.downloads.onDeterminingFilename.addListener>[0]
    > = [];
    let nextId = 41;

    vi.stubGlobal("chrome", {
      runtime: {
        id: "ext-id",
        lastError: undefined,
        getURL: (path: string) => `chrome-extension://ext-id/${path}`,
        onMessage: { addListener: (fn: (typeof messageListeners)[number]) => messageListeners.push(fn) },
      },
      storage: {
        session: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in sessionStore).map((k) => [k, sessionStore[k]]));
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(sessionStore, items);
          },
          remove: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) delete sessionStore[k];
          },
        },
      },
      downloads: {
        download: vi.fn((_opts: unknown, cb: (id?: number) => void) => cb(++nextId)),
        onDeterminingFilename: {
          addListener: (fn: (typeof filenameListeners)[number]) => filenameListeners.push(fn),
        },
        onChanged: { addListener: vi.fn() },
      },
    });

    vi.resetModules();
    await import("../background/index");

    const msgListener = messageListeners[0]!;
    const sendUntrusted = vi.fn();
    msgListener(
      {
        type: "DOWNLOAD",
        url: "data:application/json;base64,e30=",
        filename: "a.json",
        mimeType: "application/json",
      },
      { id: "ext-id", tab: { id: 1 } as chrome.tabs.Tab },
      sendUntrusted,
    );
    expect(sendUntrusted).toHaveBeenCalledWith({ ok: false, error: "Unauthorized download sender." });

    const badMime = await new Promise<unknown>((resolve) => {
      msgListener(
        {
          type: "DOWNLOAD",
          url: "data:application/json-evil;base64,e30=",
          filename: "a.json",
          mimeType: "application/json",
        },
        { id: "ext-id", url: "chrome-extension://ext-id/popup.html" },
        resolve,
      );
    });
    expect(badMime).toEqual({ ok: false, error: "Unsupported download URL type." });

    const [res1, res2] = await Promise.all([
      new Promise<unknown>((resolve) => {
        msgListener(
          {
            type: "DOWNLOAD",
            url: "data:application/json;base64,e30=",
            filename: "CON.json",
            mimeType: "application/json",
          },
          { id: "ext-id", url: "chrome-extension://ext-id/popup.html" },
          resolve,
        );
      }),
      new Promise<unknown>((resolve) => {
        msgListener(
          {
            type: "DOWNLOAD",
            url: "data:text/markdown;base64,IyBoaQ==",
            filename: "bad\u202ename.md",
            mimeType: "text/markdown",
          },
          { id: "ext-id", url: "chrome-extension://ext-id/popup.html" },
          resolve,
        );
      }),
    ]);
    expect(res1).toEqual({ ok: true, downloadId: 42 });
    expect(res2).toEqual({ ok: true, downloadId: 43 });

    const suggest1 = vi.fn();
    filenameListeners[0]!(
      {
        id: 42,
        byExtensionId: "ext-id",
        url: "data:application/json;base64,e30=",
      } as chrome.downloads.DownloadItem,
      suggest1,
    );
    const suggest2 = vi.fn();
    filenameListeners[0]!(
      {
        id: 43,
        byExtensionId: "ext-id",
        url: "data:text/markdown;base64,IyBoaQ==",
      } as chrome.downloads.DownloadItem,
      suggest2,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(suggest1).toHaveBeenCalledWith({
      filename: "_CON.json",
      conflictAction: "uniquify",
    });
    expect(suggest2).toHaveBeenCalledWith({
      filename: "bad name.md",
      conflictAction: "uniquify",
    });
  });

  it("supports Firefox without onDeterminingFilename or storage.session and pins blob origin", async () => {
    const messageListeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => boolean | void
    > = [];
    const downloadMock = vi.fn((_opts: unknown, cb: (id?: number) => void) => cb(7));

    vi.stubGlobal("chrome", {
      runtime: {
        id: "segue@ysfw.github.io",
        lastError: undefined,
        getURL: (path: string) => `moz-extension://test-uuid/${path}`,
        onMessage: { addListener: (fn: (typeof messageListeners)[number]) => messageListeners.push(fn) },
      },
      storage: {},
      downloads: {
        download: downloadMock,
      },
    });

    vi.resetModules();
    await import("../background/index");

    const msgListener = messageListeners[0]!;
    const send = (url: string, filename: string) =>
      new Promise<unknown>((resolve) => {
        msgListener(
          {
            type: "DOWNLOAD",
            url,
            filename,
            mimeType: "application/json",
          },
          { id: "segue@ysfw.github.io", url: "moz-extension://test-uuid/popup.html" },
          resolve,
        );
      });

    expect(await send("blob:moz-extension://other-uuid/abc", "a.json")).toEqual({
      ok: false,
      error: "Unsupported download URL type.",
    });
    expect(await send("blob:chrome-extension://ext-id/abc", "a.json")).toEqual({
      ok: false,
      error: "Unsupported download URL type.",
    });
    expect(await send("blob:https://example.com/abc", "a.json")).toEqual({
      ok: false,
      error: "Unsupported download URL type.",
    });
    expect(await send("blob:moz-extension://test-uuid/abc", "CON.json")).toEqual({
      ok: true,
      downloadId: 7,
    });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledWith(
      {
        url: "blob:moz-extension://test-uuid/abc",
        filename: "_CON.json",
        saveAs: true,
      },
      expect.any(Function),
    );

    const origCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const origRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    const createObjectURL = vi.fn(() => "blob:moz-extension://test-uuid/from-data");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
    try {
      expect(await send("data:application/json;charset=utf-8;base64,e30=", "Event Segue.json")).toEqual({
        ok: true,
        downloadId: 7,
      });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(downloadMock).toHaveBeenLastCalledWith(
        {
          url: "blob:moz-extension://test-uuid/from-data",
          filename: "Event Segue.json",
          saveAs: true,
        },
        expect.any(Function),
      );
      expect(revokeObjectURL).not.toHaveBeenCalled();
    } finally {
      if (origCreate) {
        Object.defineProperty(URL, "createObjectURL", origCreate);
      } else {
        delete (URL as { createObjectURL?: unknown }).createObjectURL;
      }
      if (origRevoke) {
        Object.defineProperty(URL, "revokeObjectURL", origRevoke);
      } else {
        delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
      }
    }
  });
});
