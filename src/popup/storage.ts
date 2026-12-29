import { DEFAULT_HANDOFF_INSTRUCTION } from "../core/document";
import { hasAnySecretInText } from "../core/secrets";
import type { PageTheme, RawExtraction } from "../types/segue";
import { isPageTheme, isRawExtraction, isRecord } from "../types/messages";

export const STORAGE_KEYS = {
  instructions: "handoff_instructions",
  autoScroll: "auto_scroll",
  lastN: "last_n",
  cacheIndex: "session_cache_index",
} as const;

// Bump when cache entry shape or key format changes so stale entries are ignored.
const CACHE_VERSION = 2;
const MAX_CACHED_CHATS = 5;
const DEFAULT_SESSION_QUOTA_BYTES = 10_485_760;
const CACHE_EXTRACTION_PREFIX = "extraction:";
const CACHE_SELECTION_PREFIX = "selection:";
const INSTRUCTIONS_DEBOUNCE_MS = 250;

export interface SavedPreferences {
  instructions: string;
  autoScroll: boolean | null;
  lastN: number | null;
}

export interface CachedExtraction {
  data: RawExtraction;
  selectedIndexes: number[] | null;
  theme: PageTheme;
}

interface CacheIndexEntry {
  key: string;
  savedAt: number;
}

interface StoredExtractionEntry {
  version: number;
  data: RawExtraction;
  savedAt: number;
  theme: PageTheme;
}

interface StoredSelectionEntry {
  version: number;
  selectedIndexes: number[];
}

function isStoredExtractionEntry(value: unknown): value is StoredExtractionEntry {
  return (
    isRecord(value) &&
    value.version === CACHE_VERSION &&
    typeof value.savedAt === "number" &&
    Number.isFinite(value.savedAt) &&
    isRawExtraction(value.data) &&
    isPageTheme(value.theme)
  );
}

function isStoredSelectionEntry(value: unknown): value is StoredSelectionEntry {
  return (
    isRecord(value) &&
    value.version === CACHE_VERSION &&
    Array.isArray(value.selectedIndexes) &&
    value.selectedIndexes.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)
  );
}

/** Build a cache key from origin, path, query, hash, and optional DOM conversation ID. */
export function normalizeCacheKey(url: string, conversationId?: string | null): string {
  let base = url;
  try {
    const parsed = new URL(url);
    const pathname =
      parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/g, "") : parsed.pathname;
    const sortedParams = Array.from(parsed.searchParams.entries()).sort(([ka, va], [kb, vb]) =>
      ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb),
    );
    const query =
      sortedParams.length > 0 ? `?${new URLSearchParams(sortedParams).toString()}` : "";
    base = `${parsed.origin}${pathname}${query}${parsed.hash}`;
  } catch {
    base = url;
  }
  const id = conversationId?.trim();
  return id ? `${base}\nchat:${id}` : base;
}

export async function loadSavedPreferences(): Promise<SavedPreferences> {
  const defaults: SavedPreferences = {
    instructions: DEFAULT_HANDOFF_INSTRUCTION,
    autoScroll: null,
    lastN: null,
  };
  try {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.instructions,
      STORAGE_KEYS.autoScroll,
      STORAGE_KEYS.lastN,
    ]);
    const savedInstructions = stored[STORAGE_KEYS.instructions];
    const savedAutoScroll = stored[STORAGE_KEYS.autoScroll];
    const savedLastN = stored[STORAGE_KEYS.lastN];
    return {
      instructions:
        typeof savedInstructions === "string" && savedInstructions.trim()
          ? savedInstructions
          : DEFAULT_HANDOFF_INSTRUCTION,
      autoScroll: typeof savedAutoScroll === "boolean" ? savedAutoScroll : null,
      lastN:
        typeof savedLastN === "number" && Number.isFinite(savedLastN) && savedLastN > 0
          ? Math.floor(savedLastN)
          : null,
    };
  } catch {
    return defaults;
  }
}

export async function savePreference(key: string, value: boolean | number): Promise<void> {
  await chrome.storage.local.set({ [key]: value });
}

let instructionsTimer: number | undefined;

export function cancelPendingInstructionsSave(): void {
  if (instructionsTimer !== undefined) {
    clearTimeout(instructionsTimer);
    instructionsTimer = undefined;
  }
}

/** Persist handoff instructions unless they match a secret pattern (never write secrets to disk). */
export async function saveInstructions(value: string): Promise<"saved" | "blocked-secret"> {
  cancelPendingInstructionsSave();
  if (hasAnySecretInText(value)) {
    return "blocked-secret";
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.instructions]: value });
  return "saved";
}

export function scheduleSaveInstructions(
  value: string,
  callbacks: { onBlocked: () => void; onError: (msg: string) => void },
): void {
  cancelPendingInstructionsSave();
  instructionsTimer = window.setTimeout(() => {
    instructionsTimer = undefined;
    saveInstructions(value)
      .then((status) => {
        if (status === "blocked-secret") callbacks.onBlocked();
      })
      .catch((err: unknown) => {
        callbacks.onError(err instanceof Error ? err.message : String(err));
      });
  }, INSTRUCTIONS_DEBOUNCE_MS);
}

async function readCacheIndex(): Promise<CacheIndexEntry[]> {
  const stored = await chrome.storage.session.get(STORAGE_KEYS.cacheIndex);
  const raw = stored[STORAGE_KEYS.cacheIndex];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is CacheIndexEntry =>
      isRecord(item) &&
      typeof item.key === "string" &&
      typeof item.savedAt === "number" &&
      Number.isFinite(item.savedAt),
  );
}

async function removeCacheEntries(keys: ReadonlyArray<string>): Promise<void> {
  if (keys.length === 0) return;
  const storageKeys = keys.flatMap((key) => [
    `${CACHE_EXTRACTION_PREFIX}${key}`,
    `${CACHE_SELECTION_PREFIX}${key}`,
  ]);
  await chrome.storage.session.remove(storageKeys);
}

function getSessionQuotaBytes(): number {
  const maybeQuota = (chrome.storage.session as { QUOTA_BYTES?: number } | undefined)?.QUOTA_BYTES;
  return typeof maybeQuota === "number" && maybeQuota > 0 ? maybeQuota : DEFAULT_SESSION_QUOTA_BYTES;
}

/** Read cached extraction for `url` and `conversationId`, clearing corrupt entries cleanly. */
export async function loadCachedExtraction(
  url: string,
  conversationId?: string | null,
): Promise<CachedExtraction | null> {
  if (!chrome.storage.session) return null;
  const key = normalizeCacheKey(url, conversationId);
  const extractionKey = `${CACHE_EXTRACTION_PREFIX}${key}`;
  const selectionKey = `${CACHE_SELECTION_PREFIX}${key}`;

  try {
    const stored = await chrome.storage.session.get([extractionKey, selectionKey]);
    if (!Object.hasOwn(stored, extractionKey)) return null;

    const rawEntry = stored[extractionKey];
    if (!isStoredExtractionEntry(rawEntry)) {
      await removeCacheEntries([key]);
      const pruned = (await readCacheIndex()).filter((entry) => entry.key !== key);
      await chrome.storage.session.set({ [STORAGE_KEYS.cacheIndex]: pruned });
      return null;
    }

    let selectedIndexes: number[] | null = null;
    if (Object.hasOwn(stored, selectionKey)) {
      const rawSel = stored[selectionKey];
      if (isStoredSelectionEntry(rawSel)) {
        selectedIndexes = rawSel.selectedIndexes;
      } else {
        await chrome.storage.session.remove(selectionKey);
      }
    }

    return {
      data: rawEntry.data,
      selectedIndexes,
      theme: rawEntry.theme,
    };
  } catch {
    return null;
  }
}

/**
 * Store extraction and selection separately so checkbox toggles don't rewrite the full
 * transcript. Evicts oldest entries at `MAX_CACHED_CHATS` or on session quota errors.
 */
export async function saveCachedExtraction(
  data: RawExtraction,
  theme: PageTheme,
  selectedIndexes: Set<number>,
  conversationId?: string | null,
): Promise<string | null> {
  if (!chrome.storage.session) return null;
  const key = normalizeCacheKey(data.url, conversationId);
  const now = Date.now();
  const extractionEntry: StoredExtractionEntry = {
    version: CACHE_VERSION,
    data,
    savedAt: now,
    theme,
  };
  const selectionEntry: StoredSelectionEntry = {
    version: CACHE_VERSION,
    selectedIndexes: Array.from(selectedIndexes),
  };

  try {
    const approxBytes = new TextEncoder().encode(
      JSON.stringify({ extractionEntry, selectionEntry }),
    ).length;
    if (approxBytes > getSessionQuotaBytes()) {
      return "Scan is too large for session cache.";
    }

    let index = (await readCacheIndex()).filter((entry) => entry.key !== key);
    index.unshift({ key, savedAt: now });

    const overflow = index.slice(MAX_CACHED_CHATS);
    if (overflow.length > 0) {
      await removeCacheEntries(overflow.map((e) => e.key));
      index = index.slice(0, MAX_CACHED_CHATS);
    }

    while (true) {
      try {
        await chrome.storage.session.set({
          [`${CACHE_EXTRACTION_PREFIX}${key}`]: extractionEntry,
          [`${CACHE_SELECTION_PREFIX}${key}`]: selectionEntry,
          [STORAGE_KEYS.cacheIndex]: index,
        });
        return null;
      } catch (err) {
        const oldest = index.length > 1 ? index.pop() : undefined;
        if (!oldest) {
          const remaining = index.filter((entry) => entry.key !== key);
          await chrome.storage.session
            .set({ [STORAGE_KEYS.cacheIndex]: remaining })
            .catch(() => undefined);
          return err instanceof Error ? err.message : String(err);
        }
        await removeCacheEntries([oldest.key]);
        await chrome.storage.session
          .set({ [STORAGE_KEYS.cacheIndex]: index })
          .catch(() => undefined);
      }
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export async function saveCachedSelection(
  url: string,
  selectedIndexes: Set<number>,
  conversationId?: string | null,
): Promise<void> {
  if (!chrome.storage.session) return;
  const key = normalizeCacheKey(url, conversationId);
  const extractionKey = `${CACHE_EXTRACTION_PREFIX}${key}`;
  try {
    const existing = await chrome.storage.session.get(extractionKey);
    if (!Object.hasOwn(existing, extractionKey)) return;
    const entry: StoredSelectionEntry = {
      version: CACHE_VERSION,
      selectedIndexes: Array.from(selectedIndexes),
    };
    await chrome.storage.session.set({
      [`${CACHE_SELECTION_PREFIX}${key}`]: entry,
    });
  } catch {
    // Non-blocking: selection stays live in memory for the current popup session.
  }
}
