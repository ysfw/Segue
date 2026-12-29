export const CODE_LANG_PATTERN = /^[a-zA-Z0-9_+#.-]+$/;
export const CODE_LANG_CLASS_REGEX = /(?:^|\s)language-([a-zA-Z0-9_+#.-]+)/;

export function normalizeCodeLanguage(raw: string | null | undefined): string {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  return trimmed && CODE_LANG_PATTERN.test(trimmed) ? trimmed : "";
}

/** Minimum 3 backticks, always longer than any run inside `text`. */
export function buildCodeFence(text: string): string {
  let maxRun = 2;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) {
        maxRun = run.length;
      }
    }
  }
  return "`".repeat(maxRun + 1);
}

/** Pick the shortest backtick delimiter absent from `text`; pad spaces if it starts or ends with one. */
export function wrapInlineCode(raw: string): string {
  if (!raw) return "";
  const usedLengths = new Set((raw.match(/`+/g) ?? []).map((run) => run.length));
  let fenceLen = 1;
  while (usedLengths.has(fenceLen)) {
    fenceLen++;
  }
  const fence = "`".repeat(fenceLen);
  const needsSpace = raw.startsWith("`") || raw.endsWith("`") || /^ .+ $/.test(raw);
  return needsSpace ? `${fence} ${raw} ${fence}` : `${fence}${raw}${fence}`;
}

export function escapeYamlString(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Collapse blank lines outside backtick or tilde fences without touching code indentation. */
export function normalizeMarkdownWhitespace(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const result: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let blankCount = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    const marker = fenceMatch?.[1];
    const info = fenceMatch?.[2] ?? "";
    if (marker) {
      const char = marker[0] as "`" | "~";
      if (!fenceChar && !(char === "`" && info.includes("`"))) {
        fenceChar = char;
        fenceLen = marker.length;
      } else if (
        fenceChar &&
        char === fenceChar &&
        marker.length >= fenceLen &&
        info.trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      blankCount = 0;
      result.push(line);
      continue;
    }

    if (fenceChar) {
      result.push(line);
      continue;
    }

    if (line.trim() === "") {
      blankCount++;
      if (blankCount <= 1) result.push("");
    } else {
      blankCount = 0;
      result.push(line.replace(/[ \t]+$/g, ""));
    }
  }

  return result.join("\n").trim();
}
