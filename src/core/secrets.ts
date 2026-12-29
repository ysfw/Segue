import type {
  HandoffArtifact,
  HandoffAttachment,
  HandoffMessage,
  SecretFinding,
} from "../types/segue";

// Patterns avoid nested quantifiers so scans stay linear on large transcripts.
// Limitation: regex-only heuristic, so placeholder keys like "sk-your-placeholder-api-key-here" can trigger warnings.
const SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "OpenAI API key", regex: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  {
    label: "GitHub token",
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  { label: "AWS access key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "Stripe live key", regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
  { label: "Slack token", regex: /\bxox[bapecrs]-[0-9A-Za-z-]{10,}\b|\bxapp-[0-9A-Za-z-]{10,}\b/ },
  {
    label: "Private key block",
    regex: /-----BEGIN (?:(?:RSA|EC|OPENSSH|DSA|ENCRYPTED) )?PRIVATE KEY-----|-----BEGIN PGP PRIVATE KEY BLOCK-----/,
  },
  {
    label: "Bearer JWT",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
];

export interface SecretScanInput {
  messages: ReadonlyArray<HandoffMessage>;
  artifacts?: ReadonlyArray<HandoffArtifact>;
  warnings?: ReadonlyArray<string>;
  url?: string;
  title?: string;
  instructions?: string;
  attachments?: ReadonlyArray<HandoffAttachment>;
}

export function hasAnySecretInText(text: string): boolean {
  if (!text) return false;
  return SECRET_PATTERNS.some((pattern) => pattern.regex.test(text));
}

/** Detect common credential formats locally without returning matched values. */
export function detectSecrets(input: SecretScanInput): SecretFinding[] {
  const messageHits = new Map<string, Set<number>>();
  const artifactHits = new Map<string, Set<string>>();
  const metadataHits = new Map<string, Set<string>>();

  for (const msg of input.messages) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(msg.content)) {
        const hit = messageHits.get(pattern.label) ?? new Set<number>();
        hit.add(msg.index);
        messageHits.set(pattern.label, hit);
      }
    }
  }

  for (const artifact of input.artifacts ?? []) {
    // Check title across every pattern up front so a content match for pattern B
    // cannot echo a title containing a secret matching pattern A.
    const titleHasAnySecret = hasAnySecretInText(artifact.title);
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(artifact.title) || pattern.regex.test(artifact.content)) {
        const hit = artifactHits.get(pattern.label) ?? new Set<string>();
        hit.add(titleHasAnySecret ? "redacted title" : artifact.title);
        artifactHits.set(pattern.label, hit);
      }
    }
  }

  const metadataFields: ReadonlyArray<[string, string]> = [
    ["url", input.url ?? ""],
    ["title", input.title ?? ""],
    ["instructions", input.instructions ?? ""],
    ["attachments", (input.attachments ?? []).map((a) => a.name).join(" ")],
    ["warnings", (input.warnings ?? []).join(" ")],
  ];
  for (const [fieldName, text] of metadataFields) {
    if (!text) continue;
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(text)) {
        const hit = metadataHits.get(pattern.label) ?? new Set<string>();
        hit.add(fieldName);
        metadataHits.set(pattern.label, hit);
      }
    }
  }

  const findings: SecretFinding[] = [];
  for (const [label, indexes] of messageHits.entries()) {
    findings.push({
      label,
      scope: "message",
      messageIndexes: Array.from(indexes).sort((a, b) => a - b),
      artifactTitles: [],
      metadataFields: [],
    });
  }
  for (const [label, titles] of artifactHits.entries()) {
    findings.push({
      label,
      scope: "artifact",
      messageIndexes: [],
      artifactTitles: Array.from(titles),
      metadataFields: [],
    });
  }
  for (const [label, fields] of metadataHits.entries()) {
    findings.push({
      label,
      scope: "metadata",
      messageIndexes: [],
      artifactTitles: [],
      metadataFields: Array.from(fields),
    });
  }
  return findings;
}

/** Precompute per-message secret labels once so checkbox toggling stays O(N). */
export function scanMessageSecretLabels(
  messages: ReadonlyArray<HandoffMessage>,
): Map<number, string[]> {
  const result = new Map<number, string[]>();
  for (const msg of messages) {
    const labels: string[] = [];
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(msg.content)) {
        labels.push(pattern.label);
      }
    }
    if (labels.length > 0) {
      result.set(msg.index, labels);
    }
  }
  return result;
}
