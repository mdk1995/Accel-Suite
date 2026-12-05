import { invoke } from "@tauri-apps/api/core";
import { Curve, DEFAULT_CURVE, FIELDS, PRESETS, drawGraph, withLutData } from "./curve";
import { PointEditor } from "./point-editor";
import { POINT_LIMITS, simplify, validatePoints } from "./spline";
import { initCalibration } from "./calibration/ui";
// The DPI module pulls in every OpenMouse driver; load it only when scanning.
const loadDpi = () => import("./dpi");

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface Status {
  driverInstalled: boolean;
  driverVersion: string | null;
  versionSupported: boolean;
  rawaccelDir: string | null;
  writerFound: boolean;
  templateFound: boolean;
}
interface Profile { name: string; curve: Curve; dpi: number | null; apps: string[] }

let curve: Curve = { ...DEFAULT_CURVE };

// ---------- Tabs (WAI-ARIA tabs pattern, arrow-key navigation) ----------
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
function selectTab(tab: HTMLButtonElement) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")!).hidden = !on;
  }
  tab.focus();
}
tabs.forEach((t, i) => {
  t.addEventListener("click", () => selectTab(t));
  t.addEventListener("keydown", (e) => {
    const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (dir) selectTab(tabs[(i + dir + tabs.length) % tabs.length]);
    if (e.key === "Home") selectTab(tabs[0]);
    if (e.key === "End") selectTab(tabs[tabs.length - 1]);
  });
});

// ---------- Curve editor ----------
function renderFields() {
  const basic = $("fields");
  const adv = $("advanced-fields");
  basic.replaceChildren();
  adv.replaceChildren();
  for (const f of FIELDS) {
    if (f.modes !== "all" && !f.modes.includes(curve.mode)) continue;
    const id = `f-${f.key}`;
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.innerHTML = `
      <label for="${id}">${f.label}</label>
      <div class="pair">
        <input type="range" id="${id}-range" min="${f.min}" max="${f.max}" step="${f.step}"
               aria-label="${f.label} slider" aria-describedby="${id}-help" />
        <input type="number" id="${id}" min="${f.min}" max="${f.max}" step="${f.step}" aria-describedby="${id}-help" />
      </div>
      <small id="${id}-help" class="hint">${f.help}</small>`;
    const range = wrap.querySelector<HTMLInputElement>(`#${id}-range`)!;
    const num = wrap.querySelector<HTMLInputElement>(`#${id}`)!;
    range.value = num.value = String(curve[f.key]);
    const set = (src: HTMLInputElement, other: HTMLInputElement) => {
      const v = Number(src.value);
      if (!Number.isFinite(v)) return;
      (curve[f.key] as number) = v;
      other.value = src.value;
      redraw();
    };
    range.addEventListener("input", () => set(range, num));
    num.addEventListener("change", () => set(num, range));
    (f.advanced ? adv : basic).append(wrap);
  }
}

// Point-based editor, created the first time "Custom (points)" is chosen.
let pointEditor: PointEditor | null = null;

function syncForm() {
  $<HTMLSelectElement>("mode").value = curve.mode;
  $<HTMLInputElement>("gain").checked = curve.gain;
  const lut = curve.mode === "lut";
  $("graph-figure").hidden = lut;
  $("point-editor-wrap").hidden = !lut;
  $("gain-wrap").hidden = lut; // a point table is always applied as sensitivity
  if (lut) {
    pointEditor ??= new PointEditor($("point-editor"), {
      onChange: (points, interp) => {
        curve.lutPoints = points;
        curve.lutInterp = interp;
      },
      onMeasure: () => {
        $("speed-test").hidden = false;
        $("speed-box").focus();
      },
    });
    pointEditor.set(curve.lutPoints, curve.lutInterp);
    showSpeedMarkers(loadSpeeds());
  }
  renderFields();
  redraw();
}

function redraw() {
  if (curve.mode === "lut") return; // the point editor draws its own chart
  $("graph-summary").textContent = drawGraph($<HTMLCanvasElement>("graph"), curve);
}

// ---------- Speed test (point editor) ----------
interface SavedSpeeds { p95: number; top: number; at: string }
const SPEED_KEY = "measured-speeds";

function loadSpeeds(): SavedSpeeds | null {
  try {
    return JSON.parse(localStorage.getItem(SPEED_KEY) ?? "null");
  } catch {
    return null;
  }
}

function showSpeedMarkers(s: SavedSpeeds | null) {
  if (!s || !pointEditor) return;
  pointEditor.setMarkers([
    { x: s.p95, label: `95%: ${s.p95.toFixed(0)}` },
    { x: s.top, label: `top: ${s.top.toFixed(0)}` },
  ]);
}

{
  const box = $("speed-box");
  const result = $("speed-result");
  const MAX_MS = 30_000;
  let stop: (() => void) | null = null;
  let samples: import("./speed-test").Sample[] = [];
  let active: Curve | null = null;
  let timer = 0;

  const start = async () => {
    if (stop) return;
    const { captureSpeeds } = await import("./speed-test");
    // What RawAccel is doing right now, so its scaling can be undone.
    active = null;
    try {
      active = (await invoke<{ curve: Curve | null }>("read_rawaccel_curve")).curve;
    } catch {
      /* not set up: deltas are taken as-is */
    }
    samples = [];
    stop = captureSpeeds(box, (s) => samples.push(s));
    const lockable = box as HTMLElement & { requestPointerLock(o?: object): Promise<void> };
    try {
      try {
        await lockable.requestPointerLock({ unadjustedMovement: true });
      } catch {
        await lockable.requestPointerLock(); // raw (unadjusted) input not offered: plain lock
      }
    } catch (e) {
      stop();
      stop = null;
      result.textContent = `Couldn't capture the mouse here (${e instanceof Error ? e.message : e}).`;
      return;
    }
    box.dataset.active = "true";
    box.textContent = "Flick fast for ~5 seconds, then press Esc";
    timer = window.setTimeout(() => document.exitPointerLock(), MAX_MS);
  };

  document.addEventListener("pointerlockchange", async () => {
    if (document.pointerLockElement === box || !stop) return;
    clearTimeout(timer);
    stop();
    stop = null;
    box.dataset.active = "false";
    box.textContent = "Click here to measure again";
    const { reportSpeeds, summarize } = await import("./speed-test");
    const s = summarize(reportSpeeds(samples, active), active);
    if (!s) {
      result.textContent = "Not enough movement recorded. Try again and move the mouse more.";
      return;
    }
    const saved: SavedSpeeds = { p95: s.p95, top: s.top, at: new Date().toISOString() };
    localStorage.setItem(SPEED_KEY, JSON.stringify(saved));
    showSpeedMarkers(saved);
    const range = pointEditor?.showUpTo(s.top);
    result.textContent =
      `Top speed ${s.top.toFixed(1)} counts/ms (fastest 0.1% of reports; single peak ${s.max.toFixed(1)}). ` +
      `95% of your movement is below ${s.p95.toFixed(1)}, typical ${s.median.toFixed(1)}. ` +
      (range ? `Chart range set to 0–${range}. ` : "") +
      (active
        ? s.approximate
          ? "· Your active RawAccel acceleration was undone approximately."
          : "· Your active RawAccel settings were taken into account."
        : "· RawAccel settings couldn't be read, so speeds are as received.");
  });

  box.addEventListener("click", start);
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      start();
    }
  });
}

/** Validates and prepares the curve for RawAccel; null (with a message) if invalid. */
function prepared(status: HTMLElement): Curve | null {
  if (curve.mode === "lut") {
    const err = validatePoints(curve.lutPoints);
    if (err) {
      status.textContent = `Not applied: ${err}`;
      return null;
    }
  }
  return withLutData(curve);
}

$<HTMLSelectElement>("mode").addEventListener("change", (e) => {
  curve.mode = (e.target as HTMLSelectElement).value as Curve["mode"];
  syncForm();
});
$<HTMLInputElement>("gain").addEventListener("change", (e) => {
  curve.gain = (e.target as HTMLInputElement).checked;
});

for (const p of PRESETS) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = p.name;
  b.addEventListener("click", () => {
    curve = { ...DEFAULT_CURVE, sensitivity: curve.sensitivity, ...p.curve };
    syncForm();
    $("apply-status").textContent = `Preset "${p.name}" loaded. Press Apply to use it.`;
  });
  $("presets").append(b);
}

$("reset").addEventListener("click", () => {
  curve = { ...DEFAULT_CURVE };
  syncForm();
  $("apply-status").textContent = "Defaults loaded. Press Apply to use them.";
});

// Pull the curve RawAccel is currently using into the editor (incl. tables).
$("load-rawaccel").addEventListener("click", async () => {
  const status = $("apply-status");
  try {
    const res = await invoke<{ curve: Curve | null; message: string | null }>("read_rawaccel_curve");
    if (!res.curve) {
      status.textContent = res.message ?? "Couldn't read RawAccel's settings.";
      return;
    }
    curve = { ...DEFAULT_CURVE, ...res.curve };
    if (curve.mode === "lut") {
      // A dense table (up to 257 points) becomes a handful of editable points.
      if (curve.lutPoints.length > POINT_LIMITS.maxPoints || curve.lutPoints.length > 24) {
        curve.lutPoints = simplify(curve.lutPoints, 0.002);
      }
      if (curve.lutPoints.length < 2) curve.lutPoints = DEFAULT_CURVE.lutPoints;
    } else {
      curve.lutPoints = DEFAULT_CURVE.lutPoints;
      curve.lutInterp = DEFAULT_CURVE.lutInterp;
    }
    syncForm();
    status.textContent = "Loaded your current RawAccel settings.";
  } catch (e) {
    status.textContent = `Couldn't read RawAccel's settings: ${e}`;
  }
});

$("curve-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $<HTMLButtonElement>("apply");
  const status = $("apply-status");
  const ready = prepared(status);
  if (!ready) return;
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  status.textContent = "Applying… (the driver takes about a second)";
  try {
    status.textContent = await invoke<string>("apply_curve", { curve: ready });
  } catch (err) {
    status.textContent = `Not applied: ${err}`;
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
  }
});

// ---------- Driver status / setup ----------
async function refreshStatus() {
  const s = await invoke<Status>("rawaccel_status");
  const el = $("driver-status");
  if (!s.driverInstalled) el.textContent = "RawAccel driver not found. Install it, then restart.";
  else if (!s.versionSupported) el.textContent = `RawAccel ${s.driverVersion} found, but this app supports 1.7.x.`;
  else if (!s.writerFound) el.textContent = `RawAccel ${s.driverVersion} ready. Set its folder in Setup.`;
  else if (!s.templateFound) el.textContent = "Open the RawAccel GUI once so it creates settings.json.";
  else el.textContent = `RawAccel ${s.driverVersion} ready.`;
  el.dataset.ok = String(s.driverInstalled && s.versionSupported && s.writerFound && s.templateFound);
  if (s.rawaccelDir) $<HTMLInputElement>("ra-dir").value = s.rawaccelDir;
}

$("setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await invoke("set_rawaccel_dir", { dir: $<HTMLInputElement>("ra-dir").value });
    $("setup-status").textContent = "Saved.";
    refreshStatus();
    document.dispatchEvent(new Event("rawaccel-setup-changed"));
  } catch (err) {
    $("setup-status").textContent = String(err);
  }
});

// ---------- Profiles ----------
function renderProfiles(list: Profile[]) {
  const ul = $("profile-list");
  ul.replaceChildren();
  if (!list.length) {
    ul.innerHTML = `<li class="hint">No profiles yet.</li>`;
    return;
  }
  for (const p of list) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${p.name} — ${p.curve.mode}, sens ${p.curve.sensitivity}${p.dpi ? `, ${p.dpi} DPI` : ""}`;
    const load = document.createElement("button");
    load.textContent = "Load";
    load.setAttribute("aria-label", `Load profile ${p.name}`);
    load.addEventListener("click", () => {
      curve = { ...DEFAULT_CURVE, ...p.curve };
      // Profiles from before point curves existed carry an empty point list.
      if (!curve.lutPoints || curve.lutPoints.length < 2) curve.lutPoints = DEFAULT_CURVE.lutPoints;
      syncForm();
      selectTab($("tab-curve") as HTMLButtonElement);
      $("apply-status").textContent = `Profile "${p.name}" loaded. Press Apply to use it.`;
    });
    const del = document.createElement("button");
    del.textContent = "Delete";
    del.setAttribute("aria-label", `Delete profile ${p.name}`);
    del.addEventListener("click", async () => {
      if (confirm(`Delete profile "${p.name}"?`)) renderProfiles(await invoke("delete_profile", { name: p.name }));
    });
    li.append(label, load, del);
    ul.append(li);
  }
}

$("profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const dpiRaw = $<HTMLInputElement>("profile-dpi").value;
  const profile: Profile = {
    name: $<HTMLInputElement>("profile-name").value.trim(),
    curve: withLutData({ ...curve, lutPoints: curve.lutPoints.map((p) => [p[0], p[1]]) }),
    dpi: dpiRaw ? Number(dpiRaw) : null,
    apps: [],
  };
  try {
    renderProfiles(await invoke("save_profile", { profile }));
    $<HTMLInputElement>("profile-name").value = "";
  } catch (err) {
    alert(err);
  }
});

// ---------- DPI / devices ----------
$("scan").addEventListener("click", async () => {
  const ul = $("device-list");
  ul.innerHTML = `<li aria-busy="true">Scanning…</li>`;
  $("bridge-status").textContent = (await invoke<boolean>("bridge_status"))
    ? "OpenMouse Bridge is running."
    : "OpenMouse Bridge not detected (optional).";
  try {
    const { scanMice, hex } = await loadDpi();
    const mice = await scanMice();
    ul.replaceChildren();
    for (const m of mice) {
      const li = document.createElement("li");
      li.textContent = `${m.name} (${hex(m.vendorId)}:${hex(m.productId)}) — ${
        m.brand ? `supported: ${m.brand} driver` : "no OpenMouse driver"
      }`;
      ul.append(li);
    }
    if (!mice.length) ul.innerHTML = `<li class="hint">No HID devices found.</li>`;
  } catch (err) {
    ul.innerHTML = "";
    const li = document.createElement("li");
    li.textContent = `Scan failed: ${err}`;
    ul.append(li);
  }
});

// ---------- Calibration: input spike ----------
{
  const area = $("spike-area");
  const out = $("spike-result");
  let session: { setUnadjusted(u: "granted" | "not-supported" | "error"): void; stop(): unknown } | null = null;

  const start = async () => {
    if (session) return;
    const { startSpike, lockPointer, describe } = await import("./input-spike");
    session = startSpike(area, (r) => (out.textContent = describe(r)));
    area.dataset.active = "true";
    area.textContent = "Move the mouse… (Esc to stop)";
    session.setUnadjusted(await lockPointer(area));
  };

  document.addEventListener("pointerlockchange", () => {
    if (document.pointerLockElement === area || !session) return;
    session.stop();
    session = null;
    area.dataset.active = "false";
    area.textContent = "Click here to run again";
  });

  area.addEventListener("click", start);
  area.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      start();
    }
  });
}

// ---------- Calibration test ----------
initCalibration();

// ---------- Init ----------
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", redraw);
syncForm();
refreshStatus().catch((e) => ($("driver-status").textContent = String(e)));
invoke<Profile[]>("list_profiles").then(renderProfiles).catch(() => {});
// The calibration analysis can create profiles too.
document.addEventListener("profiles-changed", () => {
  invoke<Profile[]>("list_profiles").then(renderProfiles).catch(() => {});
});
