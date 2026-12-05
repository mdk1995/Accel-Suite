// Themes: colour scheme, accent, neutral tint and contrast.
//
// A theme chooses the accent's HUE and colourfulness; the stylesheet sets its
// lightness per scheme. That way no theme (built-in, custom or imported) can
// make text, buttons or focus rings unreadable.

import { hexToOklch } from "./color";

export type Scheme = "system" | "light" | "dark";
export type Contrast = "standard" | "high";

export interface Theme {
  name: string;
  scheme: Scheme;
  /** "windows" = the Windows accent colour, or "#rrggbb". */
  accent: string;
  /** How strongly neutrals take on the accent hue: 0 = pure grey, 1 = default, 2 = strong. */
  tint: number;
  contrast: Contrast;
}

/** The app's own look: warm gold on white. Hue 82° reads as gold, not olive, at the accent's fixed lightness. */
export const BRAND: Theme = { name: "Accel Suite", scheme: "light", accent: "#cf9a1d", tint: 0.3, contrast: "standard" };

export const BUILT_IN: Theme[] = [
  BRAND,
  { name: "Windows", scheme: "system", accent: "windows", tint: 1, contrast: "standard" },
  { name: "Sky", scheme: "system", accent: "#2f7fd8", tint: 1, contrast: "standard" },
  { name: "Teal", scheme: "system", accent: "#0f8a86", tint: 1, contrast: "standard" },
  { name: "Forest", scheme: "system", accent: "#3c8a4a", tint: 0.8, contrast: "standard" },
  { name: "Ember", scheme: "system", accent: "#d35a1e", tint: 0.6, contrast: "standard" },
  { name: "Plum", scheme: "system", accent: "#8a4fbf", tint: 0.8, contrast: "standard" },
  { name: "Graphite", scheme: "dark", accent: "#2f7fd8", tint: 0, contrast: "standard" },
  { name: "High contrast", scheme: "system", accent: "windows", tint: 0.5, contrast: "high" },
];

export const DEFAULT_THEME = BUILT_IN[0];
const HEX = /^#[0-9a-f]{6}$/i;
const TINT_MAX = 2;

/** Accent hue and chroma the stylesheet uses; chroma kept in a range that reads as a signal. */
export function accentParams(hex: string): { hue: number; chroma: number } {
  const [, c, h] = hexToOklch(hex);
  // A near-grey colour has no meaningful hue; keep chroma usable either way.
  return { hue: h, chroma: Math.min(0.2, Math.max(0.12, c * 1.6)) };
}

/**
 * Validates an imported or stored theme. Returns a clean copy, or an error
 * message saying what's wrong. Unknown extra fields are dropped.
 */
export function parseTheme(input: unknown): Theme | string {
  if (typeof input !== "object" || input === null) return "A theme must be a JSON object.";
  const t = input as Record<string, unknown>;
  const name = typeof t.name === "string" ? t.name.trim() : "";
  if (!name || name.length > 40) return "The theme needs a name of 1 to 40 characters.";
  if (!["system", "light", "dark"].includes(t.scheme as string)) return 'scheme must be "system", "light" or "dark".';
  if (t.accent !== "windows" && !(typeof t.accent === "string" && HEX.test(t.accent))) {
    return 'accent must be "windows" or a colour like "#2f7fd8".';
  }
  if (typeof t.tint !== "number" || !Number.isFinite(t.tint) || t.tint < 0 || t.tint > TINT_MAX) {
    return `tint must be a number from 0 to ${TINT_MAX}.`;
  }
  if (!["standard", "high"].includes(t.contrast as string)) return 'contrast must be "standard" or "high".';
  return {
    name,
    scheme: t.scheme as Scheme,
    accent: (t.accent as string).toLowerCase(),
    tint: t.tint,
    contrast: t.contrast as Contrast,
  };
}

/** Text form for sharing. */
export function exportTheme(t: Theme): string {
  return JSON.stringify({ name: t.name, scheme: t.scheme, accent: t.accent, tint: t.tint, contrast: t.contrast }, null, 2);
}

export function importTheme(text: string): Theme | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "That isn't valid theme text (it should be JSON, as produced by Copy theme).";
  }
  return parseTheme(data);
}

// ---------- storage ----------

const ACTIVE_KEY = "theme-active";
const SAVED_KEY = "themes-saved";

export function loadActive(): Theme {
  // The brand theme became the default after themes shipped; move everyone to it once.
  if (!localStorage.getItem("theme-brand-v1")) {
    localStorage.setItem("theme-brand-v1", "1");
    localStorage.removeItem(ACTIVE_KEY);
  }
  try {
    const t = parseTheme(JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "null"));
    return typeof t === "string" ? { ...DEFAULT_THEME } : t;
  } catch {
    return { ...DEFAULT_THEME };
  }
}

export function saveActive(t: Theme) {
  localStorage.setItem(ACTIVE_KEY, exportTheme(t));
}

export function loadSaved(): Theme[] {
  try {
    const list = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "[]");
    return Array.isArray(list) ? list.map(parseTheme).filter((t): t is Theme => typeof t !== "string") : [];
  } catch {
    return [];
  }
}

export function storeSaved(list: Theme[]) {
  localStorage.setItem(SAVED_KEY, JSON.stringify(list));
}

/** Adds or replaces (by name, case-insensitive) a saved theme. Built-in names are reserved. */
export function upsertSaved(list: Theme[], t: Theme): Theme[] | string {
  if (BUILT_IN.some((b) => b.name.toLowerCase() === t.name.toLowerCase())) {
    return `"${t.name}" is a built-in theme name. Choose another name.`;
  }
  const rest = list.filter((x) => x.name.toLowerCase() !== t.name.toLowerCase());
  return [...rest, t].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- applying ----------

let windowsAccent: string | null = null;
let current: Theme = DEFAULT_THEME;

/** The accent colour in effect ("windows" resolved), or null if unknown. */
export function effectiveAccent(t: Theme = current): string | null {
  return t.accent === "windows" ? windowsAccent : t.accent;
}

export function setWindowsAccent(hex: string | null) {
  windowsAccent = hex;
  applyTheme(current);
}

export function currentTheme(): Theme {
  return current;
}

export function applyTheme(t: Theme) {
  current = t;
  const root = document.documentElement;
  root.style.colorScheme = t.scheme === "system" ? "light dark" : t.scheme;
  root.dataset.contrast = t.contrast;
  root.style.setProperty("--tint-k", String(t.tint));
  const hex = effectiveAccent(t);
  if (hex) {
    const { hue, chroma } = accentParams(hex);
    root.style.setProperty("--hue", hue.toFixed(1));
    root.style.setProperty("--accent-c", chroma.toFixed(3));
  } else {
    for (const p of ["--hue", "--accent-c"]) root.style.removeProperty(p);
  }
}
