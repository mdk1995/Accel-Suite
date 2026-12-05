// Runs the flick test. Each trial: view recentres, short pause (mouse input
// ignored, so the player can reposition the mouse), target appears, player
// gets ONE shot within TRIAL_TIMEOUT_MS. Every raw mouse sample is recorded.

import type { Curve } from "../curve";
import { TARGET_RADIUS_DEG, TestSettings, cmPer360, degPerCount } from "./config";
import { AimScene } from "./scene";
import { TrialSpec, View, angleBetween, applyDelta, buildSchedule, shotError, targetView } from "./schedule";

const HOME: View = { yaw: 0, pitch: 0 };
export const TRIAL_TIMEOUT_MS = 1500;
/**
 * Version of the instructions shown to the player. Instructions change how
 * people flick, so runs under different protocols are never combined.
 *   1 = no instructions (runs before 2026-12-05)
 *   2 = "flick as fast as you can, stay focused, misses are fine"
 */
export const PROTOCOL = 2;
/** Pause between shots; input is ignored so the mouse can be lifted and re-centred. */
const RESET_DELAY_MS: [number, number] = [450, 800];
/**
 * Clicks earlier than this after a target appears are ignored: no one can see
 * and aim that fast, so they are leftovers (double-clicks, late presses from
 * the previous shot), not shots.
 */
export const MIN_SHOT_MS = 100;

export type Outcome = "hit" | "miss" | "timeout";

export interface TrialRecord {
  index: number;
  warmup: boolean;
  directionDeg: number;
  distanceDeg: number;
  /** Camera view when the target appeared (always home). */
  start: View;
  /** Target view (absolute). */
  target: View;
  /** Flat [t, dx, dy, ...]; t in ms since the target appeared, dx/dy in raw counts. */
  samples: number[];
  outcome: Outcome;
  /** ms from target appearing to the shot; null on timeout. */
  shotMs: number | null;
  /** View at the shot, or at the timeout. */
  end: View;
  /** Angular distance from the end view to the target centre (precision). */
  endErrorDeg: number;
  /** End error along the flick direction: + overshoot, − undershoot. */
  alongDeg: number;
  /** End error sideways: + counter-clockwise of the target. */
  acrossDeg: number;
  /** Closest the crosshair got to the target centre during the trial. */
  closestErrorDeg: number;
  closestMs: number;
  /** Clicks ignored because they came within MIN_SHOT_MS of the target appearing. */
  ignoredClicks: number;
}

export interface RunData {
  version: 2;
  createdAt: string;
  seed: number;
  settings: TestSettings;
  degPerCount: number;
  cmPer360: number;
  targetRadiusDeg: number;
  trialTimeoutMs: number;
  aborted: boolean;
  /** Frames drawn per second, sampled once a second while the test ran. */
  fps: number[];
  trials: TrialRecord[];
  /**
   * RawAccel settings active when the test started (null = unknown: RawAccel
   * not set up, or a run from before this was recorded). Suggestions are
   * relative to these, so runs with different settings are never mixed.
   */
  rawaccel?: Curve | null;
  /** Instruction set the run was played under (missing = 1, no instructions). */
  protocol?: number;
}

type State = "delay" | "trial" | "paused" | "done";

export interface RunCallbacks {
  onProgress(done: number, total: number, label: string): void;
  onFps(fps: number): void;
  onPause(paused: boolean): void;
  onDone(data: RunData): void;
}

type Lockable = HTMLElement & {
  requestPointerLock(options?: { unadjustedMovement?: boolean }): Promise<void> | void;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

export class CalibrationRun {
  private scene: AimScene;
  private schedule: TrialSpec[];
  private pos = 0;
  private state: State = "paused";
  private view: View = { ...HOME };
  private k: number;
  private radius: number;
  private current: TrialRecord | null = null;
  private spawnT = 0;
  private timer = 0;
  private fpsTimer = 0;
  private data: RunData;

  constructor(private container: HTMLElement, settings: TestSettings, private cb: RunCallbacks) {
    const seed = (Math.random() * 2 ** 32) >>> 0;
    this.k = degPerCount(settings);
    this.radius = TARGET_RADIUS_DEG[settings.targetSize];
    this.schedule = buildSchedule(settings.length, seed);
    this.scene = new AimScene(
      container, settings.targetColor, this.radius, settings.fov, settings.fovType, settings.fpsCap,
    );
    this.data = {
      version: 2,
      createdAt: new Date().toISOString(),
      seed,
      settings: { ...settings },
      degPerCount: this.k,
      cmPer360: cmPer360(settings),
      targetRadiusDeg: this.radius,
      trialTimeoutMs: TRIAL_TIMEOUT_MS,
      protocol: PROTOCOL,
      aborted: false,
      fps: [],
      trials: [],
    };

    const c = this.scene.canvas;
    c.addEventListener("pointerrawupdate", this.onRaw as EventListener);
    c.addEventListener("mousedown", this.onClick);
    document.addEventListener("pointerlockchange", this.onLockChange);
    this.fpsTimer = window.setInterval(() => {
      cb.onFps(this.scene.fps);
      if (this.state === "trial" || this.state === "delay") this.data.fps.push(this.scene.fps);
    }, 1000);
  }

  get total() {
    return this.schedule.length;
  }

  /** Must be called from a user gesture (click / key press). */
  async resume() {
    if (this.state !== "paused") return;
    const c = this.scene.canvas as Lockable;
    try {
      await c.requestPointerLock({ unadjustedMovement: true });
    } catch {
      await c.requestPointerLock();
    }
  }

  quit() {
    this.data.aborted = true;
    this.finish();
  }

  private onLockChange = () => {
    const locked = document.pointerLockElement === this.scene.canvas;
    if (locked && this.state === "paused") {
      this.cb.onPause(false);
      this.startDelay();
    } else if (!locked && this.state !== "paused" && this.state !== "done") {
      // Esc: discard the trial in progress; it is repeated after resuming.
      clearTimeout(this.timer);
      this.current = null;
      this.state = "paused";
      this.scene.showTarget(null);
      this.cb.onPause(true);
    }
  };

  private startDelay() {
    this.state = "delay";
    this.view = { ...HOME };
    this.scene.setView(this.view);
    this.scene.showTarget(null);
    const spec = this.schedule[this.pos];
    this.cb.onProgress(this.pos, this.total, spec?.warmup ? "Warm-up" : "Measuring");
    const [lo, hi] = RESET_DELAY_MS;
    this.timer = window.setTimeout(this.spawn, lo + Math.random() * (hi - lo));
  }

  private spawn = () => {
    const spec = this.schedule[this.pos];
    const target = targetView(spec);
    this.current = {
      index: spec.index,
      warmup: spec.warmup,
      directionDeg: spec.directionDeg,
      distanceDeg: spec.distanceDeg,
      start: { ...this.view },
      target,
      samples: [],
      outcome: "timeout",
      shotMs: null,
      end: { ...this.view },
      endErrorDeg: 0,
      alongDeg: 0,
      acrossDeg: 0,
      closestErrorDeg: angleBetween(this.view, target),
      closestMs: 0,
      ignoredClicks: 0,
    };
    this.state = "trial";
    this.scene.showTarget(target);
    this.spawnT = performance.now();
    this.timer = window.setTimeout(() => this.endTrial("timeout", performance.now()), TRIAL_TIMEOUT_MS);
  };

  private onRaw = (e: PointerEvent) => {
    // Input during the reset pause is ignored (lets the player reposition).
    if (this.state !== "trial" || !this.current) return;
    this.view = applyDelta(this.view, e.movementX, e.movementY, this.k);
    this.scene.setView(this.view);
    const t = e.timeStamp - this.spawnT;
    this.current.samples.push(r2(t), e.movementX, e.movementY);
    const err = angleBetween(this.view, this.current.target);
    if (err < this.current.closestErrorDeg) {
      this.current.closestErrorDeg = err;
      this.current.closestMs = r2(t);
    }
  };

  private onClick = (e: MouseEvent) => {
    if (e.button !== 0 || document.pointerLockElement !== this.scene.canvas) return;
    // No target on screen (reset pause, paused, done): ignore.
    if (this.state !== "trial" || !this.current) return;
    if (e.timeStamp - this.spawnT < MIN_SHOT_MS) {
      this.current.ignoredClicks++;
      return;
    }
    const hit = angleBetween(this.view, this.current.target) <= this.radius;
    this.endTrial(hit ? "hit" : "miss", e.timeStamp);
  };

  private endTrial(outcome: Outcome, at: number) {
    clearTimeout(this.timer);
    const cur = this.current;
    if (!cur || this.state !== "trial") return;
    cur.outcome = outcome;
    cur.shotMs = outcome === "timeout" ? null : r2(at - this.spawnT);
    // Full precision: end views feed the fitting step.
    cur.end = { ...this.view };
    cur.endErrorDeg = angleBetween(this.view, cur.target);
    const { along, across } = shotError(cur.start, cur.target, this.view);
    cur.alongDeg = along;
    cur.acrossDeg = across;
    this.data.trials.push(cur);
    this.current = null;
    this.pos++;
    if (this.pos >= this.schedule.length) this.finish();
    else this.startDelay();
  }

  private finish() {
    if (this.state === "done") return;
    clearTimeout(this.timer);
    this.state = "done";
    if (document.pointerLockElement === this.scene.canvas) document.exitPointerLock();
    this.cb.onProgress(this.pos, this.total, "Done");
    this.cb.onDone(this.data);
  }

  dispose() {
    clearTimeout(this.timer);
    clearInterval(this.fpsTimer);
    const c = this.scene.canvas;
    c.removeEventListener("pointerrawupdate", this.onRaw as EventListener);
    c.removeEventListener("mousedown", this.onClick);
    document.removeEventListener("pointerlockchange", this.onLockChange);
    this.scene.dispose();
    this.container.replaceChildren();
  }
}

export interface DirectionSummary {
  direction: number;
  trials: number;
  hits: number;
  timeouts: number;
  medianShotMs: number | null;
  /** Median distance from target centre at the shot (precision), degrees. */
  medianErrorDeg: number | null;
  /** Median overshoot (+) / undershoot (−), degrees. */
  medianAlongDeg: number | null;
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Per-direction summary (warm-up excluded) until the full metrics module exists. */
export function quickSummary(d: RunData): DirectionSummary[] {
  return [0, 45, 90, 135, 180, 225, 270, 315].map((dir) => {
    const ts = d.trials.filter((t) => !t.warmup && t.directionDeg === dir);
    const shots = ts.filter((t) => t.outcome !== "timeout");
    return {
      direction: dir,
      trials: ts.length,
      hits: ts.filter((t) => t.outcome === "hit").length,
      timeouts: ts.length - shots.length,
      medianShotMs: median(shots.map((t) => t.shotMs!)),
      medianErrorDeg: median(ts.map((t) => t.endErrorDeg)),
      medianAlongDeg: median(shots.map((t) => t.alongDeg)),
    };
  });
}
