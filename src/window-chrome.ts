// Custom window frame: title bar with Aero-style caption buttons, see-through
// glass with an adjustable transparency, and an accent colour taken from the
// user's Windows personalization.
//
// Two layers make the glass:
//  1. Transparency (the slider): the page paints its background with alpha,
//     so the desktop shows through the transparent window. Works whatever the
//     Windows settings are.
//  2. Optional blur: Windows' acrylic backdrop. Apps can't set its strength.
//     Windows draws it as a SOLID colour while Settings > Personalization >
//     Colors > Transparency effects is off, so then "Clear" (no blur) is the
//     only see-through option.
//
// Not offered, after testing on Windows 11 build 26300:
//  - Mica: shows a tinted copy of the wallpaper, not what's behind the window,
//    and turns solid when the window is inactive, so it can't look like glass.
//  - Classic blur-behind (Tauri's Effect.Blur): it goes through the
//    undocumented SetWindowCompositionAttribute, which reports no error but
//    no longer blurs this (WebView2) window on recent Windows 11 builds.

import { invoke } from "@tauri-apps/api/core";
import { Effect, getCurrentWindow } from "@tauri-apps/api/window";
import { setWindowsAccent } from "./theme";

export type GlassMode = "acrylic" | "clear" | "follow";
const GLASS_KEY = "window-glass";
const TRANSPARENCY_KEY = "window-transparency";
export const MAX_TRANSPARENCY = 0.9;

interface Personalization {
  accent: string | null;
  transparency: boolean;
  lightApps: boolean;
}

let personalization: Personalization = { accent: null, transparency: true, lightApps: true };

const inTauri = () => "__TAURI_INTERNALS__" in window;

// The accent colour is handled by the theme system (theme.ts); this module
// only reports the Windows accent to it.

// ---------- glass ----------

// A stored "mica" or "blur" (from earlier builds) isn't listed, so it falls back to "follow".
const MODES: GlassMode[] = ["acrylic", "clear", "follow"];

export function glassMode(): GlassMode {
  // The first build stored "off"/"acrylic" before Clear and the slider existed;
  // start everyone once from "follow", which picks what actually works.
  if (!localStorage.getItem("window-glass-v2")) {
    localStorage.removeItem(GLASS_KEY);
    localStorage.setItem("window-glass-v2", "1");
  }
  const v = localStorage.getItem(GLASS_KEY) as GlassMode;
  return MODES.includes(v) ? v : "follow";
}

export async function setGlassMode(mode: GlassMode) {
  localStorage.setItem(GLASS_KEY, mode);
  await applyGlass();
}

/** 0 = opaque … MAX_TRANSPARENCY. */
export function transparency(): number {
  const v = Number(localStorage.getItem(TRANSPARENCY_KEY) ?? "0.35");
  return Number.isFinite(v) ? Math.min(MAX_TRANSPARENCY, Math.max(0, v)) : 0.35;
}

/** Live update while the slider moves (no backdrop change, so it's cheap). */
export function setTransparency(t: number) {
  localStorage.setItem(TRANSPARENCY_KEY, String(t));
  applyAlpha();
}

/** The blur mode actually in use, after resolving "follow". */
export function effectiveMode(): "acrylic" | "clear" {
  const mode = glassMode();
  if (mode === "follow") return personalization.transparency ? "acrylic" : "clear";
  return mode;
}

function applyAlpha() {
  const root = document.documentElement;
  // Outside the app (a plain browser) there is nothing behind the page.
  const t = inTauri() ? transparency() : 0;
  // Frame (title bar, tabs, margins) follows the slider fully; text panels go
  // at most ~40 % see-through so their text stays readable over any desktop.
  // The frame keeps a white base even at full transparency (frosted, not dark):
  // at 90 % it's still about half opaque paper over the blur.
  root.style.setProperty("--frame-a", (1 - t * 0.6).toFixed(3));
  root.style.setProperty("--panel-a", (1 - t * 0.35).toFixed(3));

  root.dataset.glass = t > 0 ? "on" : "off";
}

async function applyGlass() {
  applyAlpha();
  if (!inTauri()) return;
  const win = getCurrentWindow();
  const mode = effectiveMode();
  try {
    if (mode === "clear" || transparency() === 0) await win.clearEffects();
    else await win.setEffects({ effects: [Effect.Acrylic] });
  } catch {
    await win.clearEffects().catch(() => {}); // backdrop not supported: plain transparency still works
  }
}

// ---------- caption buttons ----------

async function syncMaxButton() {
  const btn = document.getElementById("tb-max")!;
  const max = inTauri() ? await getCurrentWindow().isMaximized() : false;
  btn.setAttribute("aria-label", max ? "Restore" : "Maximize");
  btn.title = max ? "Restore" : "Maximize";
  btn.dataset.state = max ? "restore" : "maximize";
}

export async function initWindowChrome(onPersonalization?: () => void) {
  const win = inTauri() ? getCurrentWindow() : null;
  document.getElementById("tb-min")!.addEventListener("click", () => win?.minimize());
  document.getElementById("tb-max")!.addEventListener("click", async () => {
    await win?.toggleMaximize();
    syncMaxButton();
  });
  document.getElementById("tb-close")!.addEventListener("click", () => win?.close());
  if (win) {
    win.onResized(() => syncMaxButton());
    win.onFocusChanged(async ({ payload }) => {
      document.documentElement.dataset.focused = String(payload);
      // Personalization may have changed while the app was in the background.
      if (payload) {
        await refreshPersonalization();
        onPersonalization?.();
      }
    });
  }
  await refreshPersonalization();
  syncMaxButton();
}

async function refreshPersonalization() {
  if (inTauri()) {
    try {
      personalization = await invoke<Personalization>("get_personalization");
    } catch {
      /* keep defaults */
    }
  }
  setWindowsAccent(personalization.accent);
  await applyGlass();
}

export function windowsTransparencyOn() {
  return personalization.transparency;
}

export function openColorSettings() {
  return invoke("open_color_settings");
}
