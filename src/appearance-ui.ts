// Setup → Appearance: pick, edit, save, delete and share themes.

import {
  BUILT_IN, Contrast, Scheme, Theme, applyTheme, effectiveAccent, exportTheme, importTheme, loadActive, loadSaved,
  saveActive, storeSaved, upsertSaved,
} from "./theme";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let current: Theme;
let saved: Theme[] = [];

const same = (a: Theme, b: Theme) =>
  a.scheme === b.scheme && a.accent === b.accent && a.tint === b.tint && a.contrast === b.contrast;

function status(msg: string, ok = true) {
  const el = $("th-status");
  el.textContent = msg;
  el.dataset.ok = String(ok);
}

function renderThemeList() {
  const sel = $<HTMLSelectElement>("th-theme");
  sel.replaceChildren();
  const group = (label: string, list: Theme[]) => {
    if (!list.length) return;
    const g = document.createElement("optgroup");
    g.label = label;
    for (const t of list) g.append(new Option(t.name, `${label}:${t.name}`));
    sel.append(g);
  };
  group("Built-in", BUILT_IN);
  group("Saved", saved);
  // The current theme matches a listed one by name and values, or it's been edited.
  const match = [...BUILT_IN.map((t) => ["Built-in", t] as const), ...saved.map((t) => ["Saved", t] as const)]
    .find(([, t]) => t.name === current.name && same(t, current));
  if (match) sel.value = `${match[0]}:${match[1].name}`;
  else {
    sel.prepend(new Option(`${current.name} (edited)`, "edited"));
    sel.value = "edited";
  }
  $<HTMLButtonElement>("th-delete").disabled = !sel.value.startsWith("Saved:");
}

function syncControls() {
  $<HTMLSelectElement>("th-scheme").value = current.scheme;
  const custom = current.accent !== "windows";
  $<HTMLSelectElement>("th-accent-mode").value = custom ? "custom" : "windows";
  const picker = $<HTMLInputElement>("th-accent");
  picker.disabled = !custom;
  picker.value = custom ? current.accent : effectiveAccent(current) ?? "#2f7fd8";
  $<HTMLInputElement>("th-tint").value = String(Math.round(current.tint * 100));
  $("th-tint-out").textContent = `${Math.round(current.tint * 100)}%`;
  $<HTMLSelectElement>("th-contrast").value = current.contrast;
}

function use(t: Theme) {
  current = t;
  applyTheme(current);
  saveActive(current);
  syncControls();
  renderThemeList();
}

/** A control changed: same theme name, new values ("edited" until saved). */
function edit(patch: Partial<Theme>) {
  use({ ...current, ...patch });
}

export function initAppearance() {
  saved = loadSaved();
  use(loadActive());

  $("th-theme").addEventListener("change", (e) => {
    const v = (e.target as HTMLSelectElement).value;
    const [kind, ...rest] = v.split(":");
    const name = rest.join(":");
    const t = (kind === "Built-in" ? BUILT_IN : saved).find((x) => x.name === name);
    if (t) {
      use({ ...t });
      status(`Using the ${t.name} theme.`);
    }
  });
  $("th-scheme").addEventListener("change", (e) => edit({ scheme: (e.target as HTMLSelectElement).value as Scheme }));
  $("th-accent-mode").addEventListener("change", (e) => {
    const custom = (e.target as HTMLSelectElement).value === "custom";
    edit({ accent: custom ? $<HTMLInputElement>("th-accent").value.toLowerCase() : "windows" });
  });
  // Colour picker: preview live while choosing, store when it closes.
  $("th-accent").addEventListener("input", (e) => {
    current = { ...current, accent: (e.target as HTMLInputElement).value.toLowerCase() };
    applyTheme(current);
  });
  $("th-accent").addEventListener("change", (e) => edit({ accent: (e.target as HTMLInputElement).value.toLowerCase() }));
  $("th-tint").addEventListener("input", (e) => {
    const v = Number((e.target as HTMLInputElement).value) / 100;
    $("th-tint-out").textContent = `${Math.round(v * 100)}%`;
    current = { ...current, tint: v };
    applyTheme(current);
  });
  $("th-tint").addEventListener("change", (e) => edit({ tint: Number((e.target as HTMLInputElement).value) / 100 }));
  $("th-contrast").addEventListener("change", (e) => edit({ contrast: (e.target as HTMLSelectElement).value as Contrast }));

  $("th-save").addEventListener("click", () => {
    const name = $<HTMLInputElement>("th-name").value.trim();
    if (!name) {
      status("Enter a name for the theme.", false);
      $("th-name").focus();
      return;
    }
    const t = { ...current, name };
    const next = upsertSaved(saved, t);
    if (typeof next === "string") {
      status(next, false);
      return;
    }
    saved = next;
    storeSaved(saved);
    use(t);
    $<HTMLInputElement>("th-name").value = "";
    status(`Saved the ${name} theme.`);
  });

  $("th-delete").addEventListener("click", () => {
    const v = $<HTMLSelectElement>("th-theme").value;
    if (!v.startsWith("Saved:")) return;
    const name = v.slice("Saved:".length);
    if (!confirm(`Delete the ${name} theme? This can't be undone.`)) return;
    saved = saved.filter((t) => t.name !== name);
    storeSaved(saved);
    renderThemeList();
    status(`Deleted the ${name} theme. Your current colours stay until you pick another theme.`);
  });

  $("th-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(exportTheme(current));
      status("Theme copied to the clipboard as text.");
    } catch {
      // Clipboard blocked: put the text in the box to copy by hand.
      $<HTMLTextAreaElement>("th-import").value = exportTheme(current);
      status("Couldn't use the clipboard; the theme text is in the box below to copy.", false);
    }
  });

  $("th-import-btn").addEventListener("click", () => {
    const t = importTheme($<HTMLTextAreaElement>("th-import").value);
    if (typeof t === "string") {
      status(`Not used: ${t}`, false);
      return;
    }
    use(t);
    status(`Using the ${t.name} theme. Save it to keep it in your list.`);
  });
}
