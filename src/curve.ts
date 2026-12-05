// Curve model, presets and an approximate preview. The preview is for
// orientation only: RawAccel's driver computes the real curve (gain mode
// integrates the curve, legacy mode uses it directly).

import { DEFAULT_POINTS, Interp, Pt, buildSpline, toLut } from "./spline";

export type Mode = "noaccel" | "classic" | "natural" | "power" | "lut";

export interface Curve {
  mode: Mode;
  gain: boolean;
  sensitivity: number;
  acceleration: number;
  exponentClassic: number;
  decayRate: number;
  limit: number;
  scale: number;
  exponentPower: number;
  inputOffset: number;
  cap: number; // 0 = no cap
  // Directional (RawAccel profile-level settings)
  yxRatio: number; // vertical vs horizontal
  lrRatio: number; // left vs right
  udRatio: number; // up vs down
  rotation: number; // degrees
  // Point-based curve (mode "lut"): editor control points + spline type, and
  // the sampled table RawAccel receives ([x0, y0, x1, y1, ...], y = sensitivity).
  lutPoints: Pt[];
  lutInterp: Interp;
  lutData: number[];
}

/** Fills `lutData` from the control points. Call before applying or saving. */
export function withLutData(c: Curve): Curve {
  return c.mode === "lut" ? { ...c, lutData: toLut(c.lutPoints, c.lutInterp).data } : c;
}

// Defaults mirror RawAccel 1.7's accel_args defaults.
export const DEFAULT_CURVE: Curve = {
  mode: "noaccel",
  gain: true,
  sensitivity: 1,
  acceleration: 0.005,
  exponentClassic: 2,
  decayRate: 0.1,
  limit: 1.5,
  scale: 1,
  exponentPower: 0.05,
  inputOffset: 0,
  cap: 0,
  yxRatio: 1,
  lrRatio: 1,
  udRatio: 1,
  rotation: 0,
  lutPoints: DEFAULT_POINTS,
  lutInterp: "monotone",
  lutData: [],
};

export const PRESETS: { name: string; curve: Partial<Curve> }[] = [
  { name: "Off", curve: { mode: "noaccel" } },
  { name: "Gentle linear", curve: { mode: "classic", acceleration: 0.01, exponentClassic: 2, cap: 1.5 } },
  { name: "Strong linear", curve: { mode: "classic", acceleration: 0.03, exponentClassic: 2, cap: 2.5 } },
  { name: "Natural", curve: { mode: "natural", decayRate: 0.1, limit: 1.5 } },
];

export interface Field {
  key: keyof Curve;
  label: string;
  help: string;
  min: number;
  max: number;
  step: number;
  modes: Mode[] | "all";
  advanced?: boolean;
}

export const FIELDS: Field[] = [
  { key: "sensitivity", label: "Sensitivity", help: "Overall multiplier applied to all movement.", min: 0.05, max: 5, step: 0.01, modes: "all" },
  { key: "acceleration", label: "Acceleration", help: "How quickly sensitivity rises with speed.", min: 0, max: 0.2, step: 0.001, modes: ["classic"] },
  { key: "exponentClassic", label: "Exponent", help: "2 = linear rise; higher = steeper at speed.", min: 1.01, max: 4, step: 0.01, modes: ["classic"] },
  { key: "decayRate", label: "Decay rate", help: "How fast the curve approaches its limit.", min: 0.001, max: 1, step: 0.001, modes: ["natural"] },
  { key: "limit", label: "Limit", help: "Maximum multiplier the curve approaches.", min: 1, max: 5, step: 0.01, modes: ["natural"] },
  { key: "scale", label: "Scale", help: "Speed scale for the power curve.", min: 0.01, max: 5, step: 0.01, modes: ["power"] },
  { key: "exponentPower", label: "Exponent", help: "Power curve exponent.", min: 0.01, max: 1, step: 0.01, modes: ["power"] },
  { key: "cap", label: "Cap", help: "Maximum multiplier from acceleration. 0 = no cap.", min: 0, max: 10, step: 0.01, modes: ["classic", "power"] },
  { key: "inputOffset", label: "Input offset", help: "Speed below which no acceleration is applied.", min: 0, max: 50, step: 0.1, modes: ["classic", "natural"], advanced: true },
  { key: "yxRatio", label: "Vertical / horizontal", help: "Vertical sensitivity relative to horizontal. 1 = same.", min: 0.5, max: 2, step: 0.01, modes: "all", advanced: true },
  { key: "lrRatio", label: "Left / right", help: "Leftward sensitivity relative to rightward. 1 = same.", min: 0.5, max: 2, step: 0.01, modes: "all", advanced: true },
  { key: "udRatio", label: "Up / down", help: "Upward sensitivity relative to downward. 1 = same.", min: 0.5, max: 2, step: 0.01, modes: "all", advanced: true },
  { key: "rotation", label: "Rotation (°)", help: "Rotates mouse input to correct a tilted grip or arm angle.", min: -45, max: 45, step: 0.1, modes: "all", advanced: true },
];

/** Approximate multiplier at input speed v (counts/ms), before sensitivity. */
export function multiplier(c: Curve, v: number): number {
  const x = Math.max(0, v - c.inputOffset);
  let m: number;
  switch (c.mode) {
    case "noaccel":
      return 1;
    case "lut":
      // Exact: the editor's spline is what RawAccel's table follows.
      return buildSpline(c.lutPoints, c.lutInterp)(v);
    case "classic":
      m = 1 + Math.pow(c.acceleration * x, c.exponentClassic - 1);
      break;
    case "natural":
      m = 1 + (c.limit - 1) * (1 - Math.exp(-c.decayRate * x));
      break;
    case "power":
      m = v > 0 ? Math.pow(c.scale * v, c.exponentPower) : 1;
      break;
  }
  if (c.cap > 0 && (c.mode === "classic" || c.mode === "power")) m = Math.min(m, c.cap);
  return Number.isFinite(m) ? m : 1;
}

export function outputSens(c: Curve, v: number): number {
  return c.sensitivity * multiplier(c, v);
}

const MAX_SPEED = 100;

export function drawGraph(canvas: HTMLCanvasElement, c: Curve): string {
  const ctx = canvas.getContext("2d")!;
  const css = getComputedStyle(document.documentElement);
  const fg = css.getPropertyValue("--fg").trim() || "#222";
  const muted = css.getPropertyValue("--muted").trim() || "#888";
  const accent = css.getPropertyValue("--accent").trim() || "#2a6df4";
  const { width: w, height: h } = canvas;
  const pad = { l: 48, r: 12, t: 12, b: 36 };

  const samples: [number, number][] = [];
  for (let i = 0; i <= 200; i++) {
    const v = (i / 200) * MAX_SPEED;
    samples.push([v, outputSens(c, v)]);
  }
  const yMax = Math.max(2, ...samples.map((s) => s[1])) * 1.1;
  const px = (v: number) => pad.l + (v / MAX_SPEED) * (w - pad.l - pad.r);
  const py = (s: number) => h - pad.b - (s / yMax) * (h - pad.t - pad.b);

  ctx.clearRect(0, 0, w, h);
  ctx.font = "12px system-ui, sans-serif";
  ctx.strokeStyle = muted;
  ctx.fillStyle = muted;
  ctx.lineWidth = 1;
  // Axes + gridlines with labels
  for (let i = 0; i <= 5; i++) {
    const v = (i / 5) * MAX_SPEED;
    ctx.beginPath(); ctx.moveTo(px(v), py(0)); ctx.lineTo(px(v), pad.t); ctx.globalAlpha = 0.25; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillText(String(v), px(v) - 8, h - pad.b + 16);
    const s = (i / 5) * yMax;
    ctx.beginPath(); ctx.moveTo(pad.l, py(s)); ctx.lineTo(w - pad.r, py(s)); ctx.globalAlpha = 0.25; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillText(s.toFixed(1), 8, py(s) + 4);
  }
  ctx.fillStyle = fg;
  ctx.fillText("speed (counts/ms)", w / 2 - 50, h - 4);

  ctx.strokeStyle = accent;
  ctx.lineWidth = 3;
  ctx.beginPath();
  samples.forEach(([v, s], i) => (i ? ctx.lineTo(px(v), py(s)) : ctx.moveTo(px(v), py(s))));
  ctx.stroke();

  // Text summary for screen readers.
  const at = [0, 10, 25, 50, 100].map((v) => `${outputSens(c, v).toFixed(2)}× at ${v}`);
  return `Sensitivity: ${at.join(", ")}.`;
}
