import { normalizeMessageText } from "../core/document";
import { UNTITLED_CONVERSATION } from "../platforms";
import type {
  HandoffArtifact,
  HandoffAttachment,
  HandoffMessage,
  PartialExtraction,
  RawExtraction,
} from "../types/segue";

const MAX_TOP_SETTLE_STEPS = 25;
const TOP_SETTLE_MS = 850;
const TOP_STABLE_CONFIRM_STEPS = 2;
const SWEEP_SETTLE_MS = 450;
const SWEEP_VIEWPORT_RATIO = 0.7;
const MIN_SWEEP_STEP_PX = 250;
const FALLBACK_VIEWPORT_PX = 600;
const SCROLL_TOP_THRESHOLD_PX = 200;
const SCROLL_EDGE_TOLERANCE_PX = 4;
const HEIGHT_GROWTH_HYSTERESIS_PX = 16;
const MAX_STALLED_SWEEP_STEPS = 3;
const TAIL_DEDUP_MIN_WINDOW = 20;

const URL_CHANGED_ERROR =
  "Conversation URL changed during the scan. Try again after the page finishes loading.";
const CONVERSATION_CHANGED_ERROR =
  "Conversation changed during the scan. Try again after the page finishes loading.";
const STREAMING_WARNING =
  "Assistant is still generating a reply. Wait until it finishes, then re-scan for a complete capture.";

export interface HarvestOptions {
  scrollRoot: HTMLElement | null;
  autoScroll: boolean;
  expectedUrl: string;
  signal?: AbortSignal;
  getConversationId?: () => string | null;
  isStreaming?: () => boolean;
  extractOnce: () => PartialExtraction & { panelWarnings: string[] };
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function setScrollTopInstant(el: HTMLElement, top: number): void {
  if (typeof el.scrollTo === "function") {
    try {
      el.scrollTo({ top, behavior: "instant" });
      return;
    } catch {
      // Fallback for older or mocked scrollTo implementations.
    }
  }
  el.scrollTop = top;
}

function isColumnReverse(el: HTMLElement): boolean {
  return el.ownerDocument.defaultView?.getComputedStyle(el).flexDirection === "column-reverse";
}

function containsSlice(
  haystack: ReadonlyArray<string>,
  needle: ReadonlyArray<string>,
): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const startMin = Math.max(0, haystack.length - Math.max(needle.length + 10, TAIL_DEDUP_MIN_WINDOW));
  for (let i = startMin; i <= haystack.length - needle.length; i++) {
    let allMatch = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

function normalizeBatch(
  batch: ReadonlyArray<HandoffMessage>,
): Array<{ role: HandoffMessage["role"]; content: string }> {
  return batch
    .map((m) => ({ role: m.role, content: normalizeMessageText(m.content) }))
    .filter((m) => m.content.length > 0);
}

/** Append an overlapping viewport batch into `target` in place, returning how many turns were added. */
function appendOverlappingBatch(
  target: HandoffMessage[],
  targetKeys: string[],
  batch: ReadonlyArray<HandoffMessage>,
): number {
  const cleanBatch = normalizeBatch(batch);
  if (cleanBatch.length === 0) return 0;

  const batchKeys = cleanBatch.map((m) => `${m.role}\0${m.content}`);
  let overlap = 0;
  const maxOverlap = Math.min(targetKeys.length, batchKeys.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let aligned = true;
    for (let i = 0; i < k; i++) {
      if (targetKeys[targetKeys.length - k + i] !== batchKeys[i]) {
        aligned = false;
        break;
      }
    }
    if (aligned) {
      overlap = k;
      break;
    }
  }

  if (overlap === 0 && containsSlice(targetKeys, batchKeys)) {
    return 0;
  }

  const before = target.length;
  for (let i = overlap; i < cleanBatch.length; i++) {
    const msg = cleanBatch[i];
    const key = batchKeys[i];
    if (!msg || !key) continue;
    targetKeys.push(key);
    target.push({ index: target.length + 1, role: msg.role, content: msg.content });
  }
  return target.length - before;
}

/** Merge an overlapping viewport batch into collected messages, preserving repeated turns. */
export function mergeHarvestedMessages(
  collected: ReadonlyArray<HandoffMessage>,
  batch: ReadonlyArray<HandoffMessage>,
): HandoffMessage[] {
  const cleanCollected = normalizeBatch(collected);
  const target: HandoffMessage[] = cleanCollected.map((m, idx) => ({ index: idx + 1, ...m }));
  const targetKeys = cleanCollected.map((m) => `${m.role}\0${m.content}`);
  appendOverlappingBatch(target, targetKeys, batch);
  return target;
}

function fastStringDigest(input: string): string {
  // FNV-1a digest keeps artifact dedup keys small without storing full text in the Set.
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${input.length}:${(hash >>> 0).toString(16)}`;
}

// Closure accumulator avoids esbuild class-field helpers leaking outside the content IIFE.
function createHarvestAccumulator() {
  let title = UNTITLED_CONVERSATION;
  let url = "";
  let source: RawExtraction["source"] = "chatgpt";
  const messages: HandoffMessage[] = [];
  const messageKeys: string[] = [];
  const attachments: HandoffAttachment[] = [];
  const artifacts: HandoffArtifact[] = [];
  const warnings: string[] = [];

  const seenAttachments = new Set<string>();
  const seenArtifacts = new Set<string>();
  const seenWarnings = new Set<string>();

  return {
    addSnapshot(snapshot: PartialExtraction & { panelWarnings: string[] }): number {
      source = snapshot.source;
      url = snapshot.url;
      if (snapshot.title && snapshot.title !== UNTITLED_CONVERSATION) {
        title = snapshot.title;
      }

      for (const file of snapshot.attachments) {
        const key = file.name.toLowerCase();
        if (!seenAttachments.has(key)) {
          seenAttachments.add(key);
          attachments.push(file);
        }
      }

      for (const artifact of snapshot.artifacts) {
        const key = `${artifact.kind}\0${artifact.title}\0${fastStringDigest(artifact.content)}`;
        if (!seenArtifacts.has(key)) {
          seenArtifacts.add(key);
          artifacts.push(artifact);
        }
      }

      for (const warning of snapshot.panelWarnings) {
        if (!seenWarnings.has(warning)) {
          seenWarnings.add(warning);
          warnings.push(warning);
        }
      }

      return appendOverlappingBatch(messages, messageKeys, snapshot.messages);
    },

    toExtraction(completeHistory: boolean, extraWarnings: string[]): RawExtraction {
      for (const warning of extraWarnings) {
        if (!seenWarnings.has(warning)) {
          seenWarnings.add(warning);
          warnings.push(warning);
        }
      }
      return {
        source,
        title,
        url,
        attachments,
        artifacts,
        messages,
        completeHistory,
        warnings,
      };
    },
  };
}

function checkContextAndAbort(
  expectedUrl: string,
  expectedConversationId: string | null,
  getConversationId?: () => string | null,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) {
    throw new Error("CANCELLED");
  }
  if (window.location.href !== expectedUrl) {
    throw new Error(URL_CHANGED_ERROR);
  }
  if (expectedConversationId !== null && getConversationId) {
    const currentId = getConversationId();
    if (currentId !== null && currentId !== expectedConversationId) {
      throw new Error(CONVERSATION_CHANGED_ERROR);
    }
  }
}

async function settleAtTop(
  scrollRoot: HTMLElement,
  reversed: boolean,
  options: HarvestOptions,
  expectedConversationId: string | null,
): Promise<{ settled: boolean; warning?: string }> {
  let lastHeight = scrollRoot.scrollHeight;
  let lastTopKey = "";
  let stableSteps = 0;

  for (let step = 0; step < MAX_TOP_SETTLE_STEPS; step++) {
    checkContextAndAbort(
      options.expectedUrl,
      expectedConversationId,
      options.getConversationId,
      options.signal,
    );
    // Recompute topTarget each loop so column-reverse scrollers chase newly prepended history.
    const currentMax = Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight);
    const topTarget = reversed ? -currentMax : 0;
    setScrollTopInstant(scrollRoot, topTarget);
    await wait(TOP_SETTLE_MS, options.signal);
    checkContextAndAbort(
      options.expectedUrl,
      expectedConversationId,
      options.getConversationId,
      options.signal,
    );

    const snapshot = options.extractOnce();
    const first = snapshot.messages[0];
    const topKey = first ? `${snapshot.messages.length}:${fastStringDigest(first.content)}` : "";
    const height = scrollRoot.scrollHeight;
    const updatedMax = Math.max(0, height - scrollRoot.clientHeight);
    const updatedTopTarget = reversed ? -updatedMax : 0;
    const atTop = Math.abs(scrollRoot.scrollTop - updatedTopTarget) <= SCROLL_EDGE_TOLERANCE_PX;

    if (
      first &&
      height <= lastHeight + HEIGHT_GROWTH_HYSTERESIS_PX &&
      topKey === lastTopKey &&
      atTop
    ) {
      stableSteps++;
      if (stableSteps >= TOP_STABLE_CONFIRM_STEPS) {
        return { settled: true };
      }
    } else {
      stableSteps = 0;
      lastHeight = height;
      lastTopKey = topKey;
    }
  }

  return {
    settled: false,
    warning: `Reached ${MAX_TOP_SETTLE_STEPS} scroll checks while loading the top of this chat; earliest messages may be missing.`,
  };
}

/**
 * With autoScroll on, settles at the top and sweeps downward with no step or wall-clock cap
 * on advancing chats. Stops at the bottom, or after 3 checks with no scroll or height (>16px)
 * progress.
 * Limitation: fixed settle timers (850ms top, 450ms sweep); slow networks may need manual scroll + Refresh.
 */
export async function harvestWithAutoScroll(options: HarvestOptions): Promise<RawExtraction> {
  const { scrollRoot, autoScroll, extractOnce, signal, expectedUrl, getConversationId } = options;
  const expectedConversationId = getConversationId?.() ?? null;
  checkContextAndAbort(expectedUrl, expectedConversationId, getConversationId, signal);
  const accumulator = createHarvestAccumulator();

  if (!scrollRoot) {
    accumulator.addSnapshot(extractOnce());
    return accumulator.toExtraction(
      !autoScroll,
      autoScroll
        ? ["Could not scroll this conversation automatically; only visible messages were captured."]
        : [],
    );
  }

  if (!autoScroll) {
    accumulator.addSnapshot(extractOnce());
    const warnings: string[] = [];
    if (options.isStreaming?.()) {
      warnings.push(STREAMING_WARNING);
    }
    const reversed = isColumnReverse(scrollRoot);
    const awayFromTop = reversed
      ? scrollRoot.scrollTop > -scrollRoot.scrollHeight + scrollRoot.clientHeight + SCROLL_TOP_THRESHOLD_PX
      : scrollRoot.scrollTop > SCROLL_TOP_THRESHOLD_PX;
    if (awayFromTop) {
      warnings.push("Scrolled down; older messages may be missing. Turn on Auto-scroll and refresh.");
      return accumulator.toExtraction(false, warnings);
    }
    return accumulator.toExtraction(true, warnings);
  }

  const originalTop = scrollRoot.scrollTop;
  const originalDistanceFromBottom = Math.max(0, scrollRoot.scrollHeight - scrollRoot.scrollTop);
  const reversed = isColumnReverse(scrollRoot);
  const extraWarnings: string[] = [];
  let completeHistory = true;
  let navigationAborted = false;
  let warnedStreaming = false;

  const checkStreaming = () => {
    if (!warnedStreaming && options.isStreaming?.()) {
      warnedStreaming = true;
      extraWarnings.push(STREAMING_WARNING);
    }
  };
  checkStreaming();

  try {
    const initialMax = Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight);
    if (initialMax > SCROLL_EDGE_TOLERANCE_PX) {
      const topResult = await settleAtTop(scrollRoot, reversed, options, expectedConversationId);
      if (!topResult.settled) {
        completeHistory = false;
        if (topResult.warning) extraWarnings.push(topResult.warning);
      }
    }

    let maxReachedOffset = -1;
    let prevMaxScroll = -1;
    let stalledSteps = 0;
    let offset = 0;
    let reachedBottom = false;

    while (true) {
      checkContextAndAbort(expectedUrl, expectedConversationId, getConversationId, signal);
      checkStreaming();
      const viewport = scrollRoot.clientHeight || FALLBACK_VIEWPORT_PX;
      const stepSize = Math.max(MIN_SWEEP_STEP_PX, Math.floor(viewport * SWEEP_VIEWPORT_RATIO));
      const maxScroll = Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight);
      const targetOffset = Math.min(offset, maxScroll);
      const targetTop = reversed ? -(maxScroll - targetOffset) : targetOffset;

      setScrollTopInstant(scrollRoot, targetTop);
      if (maxScroll > 0) {
        await wait(SWEEP_SETTLE_MS, signal);
      }
      checkContextAndAbort(expectedUrl, expectedConversationId, getConversationId, signal);

      accumulator.addSnapshot(extractOnce());
      const updatedMaxScroll = Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight);
      const actualOffset = reversed
        ? Math.max(0, updatedMaxScroll + scrollRoot.scrollTop)
        : Math.max(0, scrollRoot.scrollTop);

      if (actualOffset >= updatedMaxScroll - SCROLL_EDGE_TOLERANCE_PX) {
        reachedBottom = true;
        break;
      }

      // Only reset stall tracking on actual scroll or height growth so mutating text cannot loop forever.
      const movedForward = actualOffset > maxReachedOffset + 2;
      const grewSignificantly = updatedMaxScroll > prevMaxScroll + HEIGHT_GROWTH_HYSTERESIS_PX;
      if (movedForward || grewSignificantly) {
        stalledSteps = 0;
        if (actualOffset > maxReachedOffset) {
          maxReachedOffset = actualOffset;
        }
        prevMaxScroll = Math.max(prevMaxScroll, updatedMaxScroll);
      } else {
        stalledSteps++;
        if (stalledSteps >= MAX_STALLED_SWEEP_STEPS) {
          break;
        }
      }

      offset = Math.min(actualOffset + stepSize, updatedMaxScroll);
    }

    if (!reachedBottom) {
      completeHistory = false;
      extraWarnings.push(
        "Auto-scroll stalled before reaching the bottom; later messages may be missing.",
      );
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message === URL_CHANGED_ERROR || err.message === CONVERSATION_CHANGED_ERROR)
    ) {
      navigationAborted = true;
    }
    throw err;
  } finally {
    // Do not hijack scroll position in a newly navigated SPA route or swapped chat.
    if (!navigationAborted) {
      const restoredTop = reversed
        ? originalTop
        : Math.max(0, scrollRoot.scrollHeight - originalDistanceFromBottom);
      setScrollTopInstant(scrollRoot, restoredTop);
    }
  }

  return accumulator.toExtraction(completeHistory, extraWarnings);
}
