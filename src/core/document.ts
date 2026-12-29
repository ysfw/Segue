import { UNTITLED_CONVERSATION, isGenericTitle } from "../platforms";
import type { HandoffDocument, HandoffMessage, RawExtraction } from "../types/segue";
import { sanitizeFilenameSegment } from "../types/messages";
import { hasAnySecretInText } from "./secrets";

export const DEFAULT_HANDOFF_INSTRUCTION =
  "You are continuing a conversation started in another AI tool. Treat the messages below as established context, preserve prior decisions unless asked to change them, and briefly confirm the current goal and next step before proceeding.";

// Limitation: 4 chars/token is an English-prose estimate; Arabic and dense code tokenize higher.
const CHARS_PER_TOKEN_ESTIMATE = 4;
// Leave room inside the 255-byte filesystem cap for " Segue.<ext>" plus Chrome's " (99)".
const MAX_TITLE_FILENAME_BYTES = 200;
const COLLIDING_HEADING_REGEX =
  /^(?:# Handoff Context|## (?:Warnings|Referenced Attachments|Open Artifacts \/ Canvas|Conversation)|### \[\d+\] (?:User|Assistant)|---)\s*$/m;

export function normalizeMessageText(content: string): string {
  return content.replace(/\u200b/g, "").replace(/\r\n/g, "\n").trim();
}

/** Clean whitespace, drop empty turns and consecutive duplicates, and number 1..N at ingestion. */
export function cleanupMessages(messages: ReadonlyArray<HandoffMessage>): HandoffMessage[] {
  const cleaned: HandoffMessage[] = [];
  for (const msg of messages) {
    const content = normalizeMessageText(msg.content);
    if (!content) continue;
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.role === msg.role && prev.content === content) continue;
    cleaned.push({
      index: cleaned.length + 1,
      role: msg.role,
      content,
    });
  }
  return cleaned;
}

export function selectLastNMessages(
  messages: ReadonlyArray<HandoffMessage>,
  count: number,
): HandoffMessage[] {
  if (!Number.isFinite(count) || count <= 0) return [];
  if (count >= messages.length) return [...messages];
  return messages.slice(messages.length - Math.floor(count));
}

export function estimateTokensFromChars(charCount: number): number {
  if (charCount <= 0) return 0;
  return Math.ceil(charCount / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * Build `<Title> Segue.<ext>`, preserving Unicode/RTL while enforcing UTF-8 byte limits
 * and falling back to `Segue.<ext>` for empty, generic, or secret-bearing titles.
 */
export function buildFilename(title: string, ext: string): string {
  if (hasAnySecretInText(title)) {
    return `Segue.${ext}`;
  }
  const cleaned = sanitizeFilenameSegment(title, MAX_TITLE_FILENAME_BYTES);
  if (!cleaned || isGenericTitle(cleaned)) {
    return `Segue.${ext}`;
  }
  return `${cleaned} Segue.${ext}`;
}

export function hasCollidingMarkdownHeadings(messages: ReadonlyArray<HandoffMessage>): boolean {
  return messages.some((msg) => COLLIDING_HEADING_REGEX.test(msg.content));
}

/**
 * Build a HandoffDocument from already-cleaned user selections.
 * Do not re-dedupe here, or unchecking a middle turn drops repeated turns on either side.
 */
export function buildHandoffDocument(
  raw: RawExtraction,
  selectedMessages: ReadonlyArray<HandoffMessage>,
  capturedMessageCount: number,
  instructions: string,
  now: Date = new Date(),
): HandoffDocument {
  const trimmedInstructions = instructions.trim() || DEFAULT_HANDOFF_INSTRUCTION;
  const messages = selectedMessages.map((msg, i) => ({
    index: i + 1,
    role: msg.role,
    content: msg.content,
  }));
  const trimmed = messages.length < capturedMessageCount;
  const warnings = [...raw.warnings];
  if (hasCollidingMarkdownHeadings(messages)) {
    warnings.push(
      "Some messages contain Markdown headings that match handoff section headers. Use JSON export to preserve message boundaries.",
    );
  }

  const approxChars =
    trimmedInstructions.length +
    messages.reduce((sum, msg) => sum + msg.content.length + 24, 0) +
    raw.artifacts.reduce((sum, art) => sum + art.content.length + art.title.length + 32, 0);

  return {
    schema_version: "1.0",
    source: raw.source,
    title: raw.title.trim() || UNTITLED_CONVERSATION,
    url: raw.url,
    exported_at: now.toISOString(),
    complete_history: raw.completeHistory,
    trimmed,
    captured_message_count: capturedMessageCount,
    message_count: messages.length,
    estimated_tokens: estimateTokensFromChars(approxChars),
    handoff_instructions: trimmedInstructions,
    warnings,
    attachments: raw.attachments.map((file) => ({ ...file })),
    artifacts: raw.artifacts.map((artifact) => ({ ...artifact })),
    messages,
  };
}
