import {
  ALLOWED_DOWNLOAD_EXTS,
  isAllowedDownloadMime,
  isDownloadRequest,
  isRecord,
  sanitizeFilenameSegment,
  type DownloadResponse,
} from "../types/messages";

const SESSION_DL_PREFIX = "dl:";
const PENDING_QUEUE_KEY = "dl_pending_queue";
const PENDING_TTL_MS = 15_000;
const BLOB_REVOKE_FALLBACK_MS = 60_000;
const MAX_BASE_FILENAME_BYTES = 240;
const STRICT_DATA_URL_REGEX = /^data:(application\/json|text\/markdown)(?:;|,)/i;

interface PendingEntry {
  sig: string;
  filename: string;
  at: number;
}

// Serialize dl_pending_queue mutations so rapid JSON + MD clicks never overwrite each other.
let queueLock: Promise<unknown> = Promise.resolve();

function withQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueLock.then(fn, fn);
  queueLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sanitizeDownloadFilename(raw: string, mimeType: string): string {
  const expectedExt = isAllowedDownloadMime(mimeType) ? ALLOWED_DOWNLOAD_EXTS[mimeType] : "json";
  const withoutExt = raw.replace(/\.(?:json|md)$/i, "");
  const safeBase = sanitizeFilenameSegment(withoutExt, MAX_BASE_FILENAME_BYTES) || "Segue";
  return `${safeBase}.${expectedExt}`;
}

const supportsDeterminingFilename = Boolean(chrome.downloads.onDeterminingFilename);

function isAllowedDownloadUrl(url: string, mimeType: string): boolean {
  if (!isAllowedDownloadMime(mimeType)) return false;
  const dataMatch = url.match(STRICT_DATA_URL_REGEX);
  if (dataMatch) {
    return dataMatch[1]?.toLowerCase() === mimeType.toLowerCase();
  }
  return url.startsWith(`blob:${chrome.runtime.getURL("")}`);
}

async function computeUrlSignature(url: string): Promise<string> {
  if (url.startsWith("blob:")) {
    return url;
  }
  const bytes = new TextEncoder().encode(url);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function readPendingQueue(): Promise<PendingEntry[]> {
  if (!chrome.storage.session) return [];
  const stored = await chrome.storage.session.get(PENDING_QUEUE_KEY);
  const raw = stored[PENDING_QUEUE_KEY];
  if (!Array.isArray(raw)) return [];
  const cutoff = Date.now() - PENDING_TTL_MS;
  return raw.filter(
    (item): item is PendingEntry =>
      isRecord(item) &&
      typeof item.sig === "string" &&
      typeof item.filename === "string" &&
      typeof item.at === "number" &&
      item.at >= cutoff,
  );
}

async function removeQueueMatch(sig: string, filename?: string): Promise<void> {
  await withQueueLock(async () => {
    const queue = await readPendingQueue();
    const idx = queue.findIndex((e) => e.sig === sig && (!filename || e.filename === filename));
    if (idx !== -1) {
      queue.splice(idx, 1);
      await chrome.storage.session.set({ [PENDING_QUEUE_KEY]: queue });
    }
  });
}

async function popMatchingFilename(item: chrome.downloads.DownloadItem): Promise<string | null> {
  // Check dl:<id> first; fall back to the SHA-256 / blob-URL queue when onDeterminingFilename fires before downloadId arrives.
  const byIdKey = `${SESSION_DL_PREFIX}${item.id}`;
  const storedById = await chrome.storage.session.get(byIdKey);
  const mapped = storedById[byIdKey];
  const sig = await computeUrlSignature(item.url);
  if (typeof mapped === "string") {
    await chrome.storage.session.remove(byIdKey);
    await removeQueueMatch(sig, mapped);
    return mapped;
  }

  return withQueueLock(async () => {
    const queue = await readPendingQueue();
    const idx = queue.findIndex((e) => e.sig === sig);
    if (idx !== -1) {
      const [hit] = queue.splice(idx, 1);
      await chrome.storage.session.set({ [PENDING_QUEUE_KEY]: queue });
      return hit?.filename ?? null;
    }
    return null;
  });
}

function dataUrlToBlob(url: string, mimeType: string): Blob {
  const commaIdx = url.indexOf(",");
  if (commaIdx === -1) {
    throw new Error("Invalid data URL.");
  }
  const meta = url.slice(0, commaIdx);
  const data = url.slice(commaIdx + 1);
  if (/;base64$/i.test(meta)) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: `${mimeType};charset=utf-8` });
  }
  return new Blob([decodeURIComponent(data)], { type: `${mimeType};charset=utf-8` });
}

function scheduleBackgroundBlobRevoke(blobUrl: string, downloadId: number): void {
  let revoked = false;
  const cleanup = () => {
    if (revoked) return;
    revoked = true;
    URL.revokeObjectURL(blobUrl);
    chrome.downloads.onChanged?.removeListener(onChanged);
  };
  const onChanged = (delta: chrome.downloads.DownloadDelta) => {
    if (
      delta.id === downloadId &&
      (delta.state?.current === "complete" || delta.state?.current === "interrupted")
    ) {
      cleanup();
    }
  };
  chrome.downloads.onChanged?.addListener(onChanged);
  setTimeout(cleanup, BLOB_REVOKE_FALLBACK_MS);
}

// Store only filenames and signatures (never full data URLs) so worker suspension
// and concurrent JSON/MD clicks don't drop or swap filenames.
async function handleDownload(
  url: string,
  rawFilename: string,
  rawMimeType: string,
): Promise<DownloadResponse> {
  const mimeType = rawMimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!isAllowedDownloadUrl(url, mimeType)) {
    return { ok: false, error: "Unsupported download URL type." };
  }

  const filename = sanitizeDownloadFilename(rawFilename, mimeType);
  // Firefox lacks onDeterminingFilename and blocks data: URLs in downloads.download,
  // so convert data: URLs to a background-owned blob: URL that survives popup dismissal.
  if (!supportsDeterminingFilename) {
    let downloadUrl = url;
    let createdBlobUrl: string | null = null;
    if (url.startsWith("data:")) {
      createdBlobUrl = URL.createObjectURL(dataUrlToBlob(url, mimeType));
      downloadUrl = createdBlobUrl;
    }
    return new Promise((resolve) => {
      chrome.downloads.download({ url: downloadUrl, filename, saveAs: true }, (downloadId) => {
        if (chrome.runtime.lastError || downloadId === undefined) {
          if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "Download could not be started.",
          });
          return;
        }
        if (createdBlobUrl) {
          scheduleBackgroundBlobRevoke(createdBlobUrl, downloadId);
        }
        resolve({ ok: true, downloadId });
      });
    });
  }

  if (!chrome.storage.session) {
    return { ok: false, error: "Extension session storage is unavailable in this browser version." };
  }

  const sig = await computeUrlSignature(url);
  await withQueueLock(async () => {
    const queue = await readPendingQueue();
    queue.push({ sig, filename, at: Date.now() });
    await chrome.storage.session.set({ [PENDING_QUEUE_KEY]: queue });
  });

  return new Promise((resolve) => {
    chrome.downloads.download({ url, filename, saveAs: false }, (downloadId) => {
      if (chrome.runtime.lastError || downloadId === undefined) {
        void removeQueueMatch(sig, filename).finally(() => {
          resolve({
            ok: false,
            error: chrome.runtime.lastError?.message ?? "Download could not be started.",
          });
        });
        return;
      }

      void chrome.storage.session
        .set({ [`${SESSION_DL_PREFIX}${downloadId}`]: filename })
        .catch(() => undefined)
        .finally(() => {
          resolve({ ok: true, downloadId });
        });
    });
  });
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isDownloadRequest(message)) return false;
  const popupPrefix = chrome.runtime.getURL("popup.html");
  const validSender =
    sender.id === chrome.runtime.id &&
    !sender.tab &&
    (!sender.url || sender.url.startsWith(popupPrefix));
  if (!validSender) {
    sendResponse({ ok: false, error: "Unauthorized download sender." } satisfies DownloadResponse);
    return false;
  }
  handleDownload(message.url, message.filename, message.mimeType)
    .then(sendResponse)
    .catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      sendResponse({ ok: false, error: detail } satisfies DownloadResponse);
    });
  return true;
});

if (supportsDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (item.byExtensionId !== chrome.runtime.id) {
      suggest();
      return false;
    }
    popMatchingFilename(item)
      .then((filename) => {
        if (filename) {
          suggest({ filename, conflictAction: "uniquify" });
        } else {
          suggest();
        }
      })
      .catch(() => {
        suggest();
      });
    return true;
  });

  chrome.downloads.onChanged.addListener((delta) => {
    if (delta.state?.current === "complete" || delta.state?.current === "interrupted") {
      void chrome.storage.session?.remove(`${SESSION_DL_PREFIX}${delta.id}`);
    }
  });
}
