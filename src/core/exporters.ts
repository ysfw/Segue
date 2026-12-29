import type { HandoffDocument, MessageRole } from "../types/segue";
import {
  buildCodeFence,
  escapeYamlString,
  normalizeCodeLanguage,
  sanitizeSingleLine,
  wrapInlineCode,
} from "./markdown";

export interface ExportFormat {
  readonly id: "json" | "md";
  readonly label: string;
  readonly ext: string;
  readonly mimeType: string;
  readonly primary?: boolean;
  serialize(doc: HandoffDocument): string;
}

function formatRoleLabel(role: MessageRole): string {
  return role === "user" ? "User" : "Assistant";
}

export function serializeJson(doc: HandoffDocument): string {
  return JSON.stringify(doc, null, 2);
}

/** Render a HandoffDocument as Markdown with YAML frontmatter and dynamic code fences. */
export function serializeMarkdown(doc: HandoffDocument): string {
  const lines: string[] = [
    "---",
    `schema_version: ${escapeYamlString(doc.schema_version)}`,
    `source: ${doc.source}`,
    `title: ${escapeYamlString(doc.title)}`,
    `url: ${escapeYamlString(doc.url)}`,
    `exported_at: ${escapeYamlString(doc.exported_at)}`,
    `complete_history: ${doc.complete_history}`,
    `trimmed: ${doc.trimmed}`,
    `captured_message_count: ${doc.captured_message_count}`,
    `message_count: ${doc.message_count}`,
    `estimated_tokens: ${doc.estimated_tokens}`,
    "---",
    "",
    "# Handoff Context",
    "",
    ...doc.handoff_instructions
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => `> ${line}`),
    "",
  ];

  if (doc.warnings.length > 0) {
    lines.push("## Warnings", "");
    for (const warning of doc.warnings) {
      lines.push(`- ${sanitizeSingleLine(warning)}`);
    }
    lines.push("");
  }

  if (doc.attachments.length > 0) {
    lines.push("## Referenced Attachments", "");
    for (const attachment of doc.attachments) {
      lines.push(
        `- ${wrapInlineCode(sanitizeSingleLine(attachment.name))} (${sanitizeSingleLine(attachment.note)})`,
      );
    }
    lines.push("");
  }

  if (doc.artifacts.length > 0) {
    lines.push("## Open Artifacts / Canvas", "");
    for (const artifact of doc.artifacts) {
      const content = artifact.content.replace(/\r\n/g, "\n");
      const fence = buildCodeFence(content);
      const lang = normalizeCodeLanguage(artifact.language);
      lines.push(
        `### ${sanitizeSingleLine(artifact.title)} (${artifact.kind})`,
        "",
        `${fence}${lang}`,
        content,
        fence,
        "",
      );
    }
  }

  if (doc.messages.length > 0) {
    lines.push("## Conversation", "");
    for (const msg of doc.messages) {
      lines.push(`### [${msg.index}] ${formatRoleLabel(msg.role)}`, "", msg.content, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export const EXPORT_FORMATS: ReadonlyArray<ExportFormat> = [
  {
    id: "json",
    label: "JSON",
    ext: "json",
    mimeType: "application/json;charset=utf-8",
    primary: true,
    serialize: serializeJson,
  },
  {
    id: "md",
    label: "MD",
    ext: "md",
    mimeType: "text/markdown;charset=utf-8",
    serialize: serializeMarkdown,
  },
];

export function getExportFormat(id: ExportFormat["id"]): ExportFormat {
  const format = EXPORT_FORMATS.find((item) => item.id === id);
  if (!format) {
    throw new Error(`Unknown export format: ${id}`);
  }
  return format;
}
