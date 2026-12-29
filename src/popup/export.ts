import { buildFilename } from "../core/document";
import { getExportFormat, type ExportFormat } from "../core/exporters";
import type { HandoffDocument } from "../types/segue";
import { isDownloadResponse, type DownloadRequest } from "../types/messages";

// Chromium caps data: URLs at ~2 MiB (kMaxURLChars); stay below it after base64 expansion.
const MAX_DATA_URL_RAW_BYTES = 1_450_000;
const BLOB_REVOKE_FALLBACK_MS = 60_000;

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Could not prepare file for download."));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("File encoding failed."));
    reader.readAsDataURL(blob);
  });
}

function scheduleBlobRevoke(blobUrl: string, downloadId: number): void {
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
  window.setTimeout(cleanup, BLOB_REVOKE_FALLBACK_MS);
}

export async function copyExport(
  doc: HandoffDocument,
  formatId: ExportFormat["id"],
): Promise<{ ok: true; charCount: number; label: string } | { ok: false; error: string }> {
  const format = getExportFormat(formatId);
  const payload = format.serialize(doc);
  try {
    await navigator.clipboard.writeText(payload);
    return { ok: true, charCount: payload.length, label: format.label };
  } catch (err) {
    return {
      ok: false,
      error: `Clipboard copy failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function downloadExport(
  doc: HandoffDocument,
  formatId: ExportFormat["id"],
): Promise<{ ok: true; filename: string; usedBlob: boolean } | { ok: false; error: string }> {
  const format = getExportFormat(formatId);
  const payload = format.serialize(doc);
  const filename = buildFilename(doc.title, format.ext);
  const blob = new Blob([payload], { type: format.mimeType });
  const useBlobUrl = blob.size > MAX_DATA_URL_RAW_BYTES;
  let createdBlobUrl: string | null = null;

  try {
    // Use data: URLs under 1.45 MB so Save As dialogs that close the popup still work;
    // switch to blob: URLs above that to avoid Chromium's 2 MiB data: URL cap.
    const url = useBlobUrl ? (createdBlobUrl = URL.createObjectURL(blob)) : await blobToDataUrl(blob);
    const request: DownloadRequest = {
      type: "DOWNLOAD",
      url,
      filename,
      mimeType: format.mimeType.split(";", 1)[0] ?? format.mimeType,
    };
    const res: unknown = await chrome.runtime.sendMessage(request);
    if (!isDownloadResponse(res)) {
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
      return {
        ok: false,
        error: "Download failed: unexpected extension response. Reopen Segue and try again.",
      };
    }
    if (!res.ok) {
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
      return { ok: false, error: `Download failed: ${res.error}` };
    }
    if (createdBlobUrl) {
      scheduleBlobRevoke(createdBlobUrl, res.downloadId);
    }
    return { ok: true, filename, usedBlob: useBlobUrl };
  } catch (err) {
    if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    return {
      ok: false,
      error: `Download failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
