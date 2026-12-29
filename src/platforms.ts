export interface PlatformDefinition {
  readonly id: "chatgpt" | "claude" | "gemini";
  readonly label: string;
  readonly hostnames: ReadonlyArray<string>;
  readonly titleSuffixPattern: RegExp;
  readonly genericTitles: ReadonlyArray<string>;
}

// Kept DOM-free so the popup can read platform metadata without bundling site adapters.
export const PLATFORMS: ReadonlyArray<PlatformDefinition> = [
  {
    id: "chatgpt",
    label: "ChatGPT",
    hostnames: ["chatgpt.com"],
    titleSuffixPattern: /\s*[-|–—]\s*ChatGPT$/i,
    genericTitles: ["new chat", "chatgpt"],
  },
  {
    id: "claude",
    label: "Claude",
    hostnames: ["claude.ai"],
    titleSuffixPattern: /\s*[-|–—]\s*Claude$/i,
    genericTitles: ["new chat", "claude"],
  },
  {
    id: "gemini",
    label: "Gemini",
    hostnames: ["gemini.google.com"],
    titleSuffixPattern: /\s*[-|–—]\s*(?:Google )?Gemini$/i,
    genericTitles: ["new chat", "gemini", "google gemini"],
  },
];

export type SourcePlatform = (typeof PLATFORMS)[number]["id"];

export const UNTITLED_CONVERSATION = "Untitled conversation";

const PLATFORM_BY_ID = Object.fromEntries(
  PLATFORMS.map((platform) => [platform.id, platform]),
) as Record<SourcePlatform, PlatformDefinition>;

export function getPlatform(id: SourcePlatform): PlatformDefinition {
  return PLATFORM_BY_ID[id];
}

export function isGenericTitle(title: string): boolean {
  const lower = title.trim().toLowerCase();
  if (!lower || lower === UNTITLED_CONVERSATION.toLowerCase()) return true;
  return PLATFORMS.some((platform) => platform.genericTitles.includes(lower));
}

// Exact HTTPS hostname match only so http:// and extra subdomains stay rejected.
export function detectPlatformFromUrl(url: string): PlatformDefinition | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const hostname = parsed.hostname.toLowerCase();
  return PLATFORMS.find((platform) => platform.hostnames.includes(hostname)) ?? null;
}
