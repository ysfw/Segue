import { detectPlatformFromUrl, type SourcePlatform } from "../platforms";
import { chatgptAdapter } from "./chatgpt";
import { claudeAdapter } from "./claude";
import { geminiAdapter } from "./gemini";
import type { SiteAdapter } from "./shared";

const ADAPTER_BY_ID: Record<SourcePlatform, SiteAdapter> = {
  chatgpt: chatgptAdapter,
  claude: claudeAdapter,
  gemini: geminiAdapter,
};

export function findAdapterForUrl(url: string): SiteAdapter | null {
  const platform = detectPlatformFromUrl(url);
  return platform ? ADAPTER_BY_ID[platform.id] : null;
}
