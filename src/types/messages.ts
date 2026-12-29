import { PLATFORMS } from "../platforms";
import type {
  HandoffArtifact,
  HandoffAttachment,
  HandoffMessage,
  PageTheme,
  RawExtraction,
} from "./segue";

export interface IdentityRequest {
  type: "GET_IDENTITY";
}

export type IdentityResponse =
  | { ok: true; url: string; title: string; conversationId: string | null }
  | { ok: false };

export interface ExtractRequest {
  type: "EXTRACT";
  requestId: string;
  autoScroll: boolean;
  expectedUrl: string;
}

export interface CancelExtractRequest {
  type: "CANCEL_EXTRACT";
  requestId?: string;
}

export type ExtractResponse =
  | { ok: true; data: RawExtraction; theme: PageTheme; conversationId: string | null }
  | { ok: false; error: string; cancelled?: boolean };

export interface DownloadRequest {
  type: "DOWNLOAD";
  url: string;
  filename: string;
  mimeType: string;
}

export type DownloadResponse =
  | { ok: true; downloadId: number }
  | { ok: false; error: string };

export const EXTRACT_PORT_NAME = "segue-extract";
export const ALLOWED_DOWNLOAD_MIMES = ["application/json", "text/markdown"] as const;
export const ALLOWED_DOWNLOAD_EXTS: Record<(typeof ALLOWED_DOWNLOAD_MIMES)[number], string> = {
  "application/json": "json",
  "text/markdown": "md",
};

const UNSAFE_FILENAME_CHARS_REGEX = /[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const WINDOWS_RESERVED_BASENAME_REGEX = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const utf8Encoder = new TextEncoder();

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isAllowedDownloadMime(
  mime: string,
): mime is (typeof ALLOWED_DOWNLOAD_MIMES)[number] {
  const base = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (ALLOWED_DOWNLOAD_MIMES as ReadonlyArray<string>).includes(base);
}

/** Truncate along whole code points so UTF-8 byte length stays within `maxBytes`. */
export function truncateUtf8CodePoints(input: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of Array.from(input)) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/** Strip path/control/bidi/illegal chars, guard Windows device names, and cap UTF-8 bytes. */
export function sanitizeFilenameSegment(raw: string, maxBytes: number): string {
  let cleaned = raw
    .replace(/\.\./g, " ")
    .replace(UNSAFE_FILENAME_CHARS_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  cleaned = truncateUtf8CodePoints(cleaned, maxBytes).trim().replace(/[. ]+$/g, "");
  if (cleaned && WINDOWS_RESERVED_BASENAME_REGEX.test(cleaned)) {
    cleaned = truncateUtf8CodePoints(`_${cleaned}`, maxBytes);
  }
  return cleaned;
}

function isSourcePlatform(value: unknown): value is RawExtraction["source"] {
  return typeof value === "string" && PLATFORMS.some((p) => p.id === value);
}

export function isPageTheme(value: unknown): value is PageTheme {
  return value === "light" || value === "dark";
}

function isHandoffMessage(value: unknown): value is HandoffMessage {
  return (
    isRecord(value) &&
    typeof value.index === "number" &&
    Number.isFinite(value.index) &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.content === "string"
  );
}

function isHandoffAttachment(value: unknown): value is HandoffAttachment {
  return isRecord(value) && typeof value.name === "string" && typeof value.note === "string";
}

function isHandoffArtifact(value: unknown): value is HandoffArtifact {
  return (
    isRecord(value) &&
    typeof value.title === "string" &&
    (value.kind === "artifact" || value.kind === "canvas") &&
    (value.language === undefined || typeof value.language === "string") &&
    typeof value.content === "string"
  );
}

export function isRawExtraction(value: unknown): value is RawExtraction {
  if (!isRecord(value)) return false;
  return (
    isSourcePlatform(value.source) &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    typeof value.completeHistory === "boolean" &&
    Array.isArray(value.warnings) &&
    value.warnings.every((w) => typeof w === "string") &&
    Array.isArray(value.attachments) &&
    value.attachments.every(isHandoffAttachment) &&
    Array.isArray(value.artifacts) &&
    value.artifacts.every(isHandoffArtifact) &&
    Array.isArray(value.messages) &&
    value.messages.every(isHandoffMessage)
  );
}

export function isIdentityRequest(value: unknown): value is IdentityRequest {
  return isRecord(value) && value.type === "GET_IDENTITY";
}

export function isIdentityResponse(value: unknown): value is IdentityResponse {
  if (!isRecord(value) || typeof value.ok !== "boolean") return false;
  if (!value.ok) return true;
  return (
    typeof value.url === "string" &&
    typeof value.title === "string" &&
    (value.conversationId === null || typeof value.conversationId === "string")
  );
}

export function isExtractRequest(value: unknown): value is ExtractRequest {
  return (
    isRecord(value) &&
    value.type === "EXTRACT" &&
    typeof value.requestId === "string" &&
    value.requestId.length > 0 &&
    typeof value.autoScroll === "boolean" &&
    typeof value.expectedUrl === "string"
  );
}

export function isCancelExtractRequest(value: unknown): value is CancelExtractRequest {
  return (
    isRecord(value) &&
    value.type === "CANCEL_EXTRACT" &&
    (value.requestId === undefined || (typeof value.requestId === "string" && value.requestId.length > 0))
  );
}

export function isExtractResponse(value: unknown): value is ExtractResponse {
  if (!isRecord(value) || typeof value.ok !== "boolean") return false;
  if (value.ok) {
    return (
      isRawExtraction(value.data) &&
      isPageTheme(value.theme) &&
      (value.conversationId === null || typeof value.conversationId === "string")
    );
  }
  return (
    typeof value.error === "string" &&
    (value.cancelled === undefined || typeof value.cancelled === "boolean")
  );
}

export function isDownloadRequest(value: unknown): value is DownloadRequest {
  return (
    isRecord(value) &&
    value.type === "DOWNLOAD" &&
    typeof value.url === "string" &&
    typeof value.filename === "string" &&
    typeof value.mimeType === "string"
  );
}

export function isDownloadResponse(value: unknown): value is DownloadResponse {
  if (!isRecord(value) || typeof value.ok !== "boolean") return false;
  if (value.ok) {
    return typeof value.downloadId === "number" && Number.isFinite(value.downloadId);
  }
  return typeof value.error === "string";
}
