import type { PageTheme } from "../types/segue";

const DARK_CLASS_REGEX = /(?:^|\s)dark(?:-theme)?(?:\s|$)/i;
const LIGHT_CLASS_REGEX = /(?:^|\s)light(?:-theme)?(?:\s|$)/i;
const THEME_ATTRS = ["data-theme", "data-color-mode", "data-mode"] as const;
const MIN_OPAQUE_ALPHA = 0.2;
const DARK_LUMINANCE_THRESHOLD = 0.45;

function parseColorRgb(raw: string): { r: number; g: number; b: number; a: number } | null {
  // Matches `rgb(r, g, b)`, `rgba(r, g, b, a)`, and CSS Color 4 `rgb(r g b / a)`.
  const match = raw.match(
    /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i,
  );
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const a = match[4] !== undefined ? Number(match[4]) : 1;
  if ([r, g, b, a].some((n) => !Number.isFinite(n))) return null;
  return { r, g, b, a };
}

export function detectPageTheme(doc: Document): PageTheme {
  const roots = [doc.body, doc.documentElement].filter(
    (el): el is HTMLElement => el !== null && el !== undefined,
  );

  for (const el of roots) {
    const classAttr = el.getAttribute("class") ?? "";
    if (DARK_CLASS_REGEX.test(classAttr)) return "dark";
    if (LIGHT_CLASS_REGEX.test(classAttr)) return "light";
    for (const attr of THEME_ATTRS) {
      const value = el.getAttribute(attr)?.toLowerCase() ?? "";
      if (value.includes("dark")) return "dark";
      if (value.includes("light")) return "light";
    }
  }

  const view = doc.defaultView;
  if (view) {
    for (const el of [doc.body, doc.documentElement]) {
      if (!el) continue;
      const parsed = parseColorRgb(view.getComputedStyle(el).backgroundColor);
      if (!parsed || parsed.a < MIN_OPAQUE_ALPHA) continue;
      const luminance = (0.2126 * parsed.r + 0.7152 * parsed.g + 0.0722 * parsed.b) / 255;
      return luminance < DARK_LUMINANCE_THRESHOLD ? "dark" : "light";
    }
    if (view.matchMedia?.("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
  }
  return "light";
}
