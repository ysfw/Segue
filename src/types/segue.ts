import type { SourcePlatform } from "../platforms";

export type { SourcePlatform } from "../platforms";

export type MessageRole = "user" | "assistant";
export type PageTheme = "light" | "dark";

export interface HandoffMessage {
  index: number;
  role: MessageRole;
  content: string;
}

export interface HandoffAttachment {
  name: string;
  note: string;
}

export interface HandoffArtifact {
  title: string;
  kind: "artifact" | "canvas";
  language?: string;
  content: string;
}

export interface PartialExtraction {
  source: SourcePlatform;
  title: string;
  url: string;
  attachments: HandoffAttachment[];
  artifacts: HandoffArtifact[];
  messages: HandoffMessage[];
}

export interface RawExtraction extends PartialExtraction {
  completeHistory: boolean;
  warnings: string[];
}

/**
 * Exported JSON schema, versioned independently of the download filename.
 * Wire fields stay snake_case; internal TypeScript values use camelCase.
 */
export interface HandoffDocument {
  schema_version: "1.0";
  source: SourcePlatform;
  title: string;
  url: string;
  exported_at: string;
  complete_history: boolean;
  trimmed: boolean;
  captured_message_count: number;
  message_count: number;
  estimated_tokens: number;
  handoff_instructions: string;
  warnings: string[];
  attachments: HandoffAttachment[];
  artifacts: HandoffArtifact[];
  messages: HandoffMessage[];
}

export interface SecretFinding {
  label: string;
  scope: "message" | "artifact" | "metadata";
  messageIndexes: number[];
  artifactTitles: string[];
  metadataFields: string[];
}
