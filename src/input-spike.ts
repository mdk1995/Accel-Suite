// Phase 2 gate: does WebView2 give us raw mouse deltas at full polling rate?
//
// Checks:
//  1. requestPointerLock({ unadjustedMovement: true }) is honoured
//     (no Windows pointer acceleration on movementX/Y).
//  2. `pointerrawupdate` fires, and at what rate (should match the mouse's
//     polling rate, e.g. ~1000/s, while moving).
//  3. Coalesced events per pointermove, as a fallback source of samples.
// The result decides whether calibration can read input in the UI or needs
// the Rust Raw Input fallback.

export interface SpikeResult {
  unadjusted: "granted" | "not-supported" | "error";
  rawUpdateSupported: boolean;
  rawUpdatePerSec: number; // peak over 250 ms windows while moving
  moveEventsPerSec: number;
  coalescedPerSec: number;
  totalDx: number;
  totalDy: number;
  maxAbsDelta: number;
  fractionalDeltas: boolean; // non-integer deltas => scaled/adjusted input
}

type Lockable = HTMLElement & {
  requestPointerLock(options?: { unadjustedMovement?: boolean }): Promise<void> | void;
};

export async function lockPointer(el: HTMLElement): Promise<SpikeResult["unadjusted"]> {
  try {
    await (el as Lockable).requestPointerLock({ unadjustedMovement: true });
    return "granted";
  } catch (e) {
    if (e instanceof DOMException && e.name === "NotSupportedError") {
      // Fall back to a normal lock so the test can still measure rates.
      try {
        await (el as Lockable).requestPointerLock();
      } catch {
        /* ignore */
      }
      return "not-supported";
    }
    return "error";
  }
}

export function startSpike(el: HTMLElement, onUpdate: (r: SpikeResult) => void) {
  const r: SpikeResult = {
    unadjusted: "error",
    rawUpdateSupported: "onpointerrawupdate" in el,
    rawUpdatePerSec: 0,
    moveEventsPerSec: 0,
    coalescedPerSec: 0,
    totalDx: 0,
    totalDy: 0,
    maxAbsDelta: 0,
    fractionalDeltas: false,
  };

  const WINDOW_MS = 250;
  let winStart = performance.now();
  let raw = 0, moves = 0, coalesced = 0;

  const roll = () => {
    const now = performance.now();
    if (now - winStart < WINDOW_MS) return;
    const k = 1000 / (now - winStart);
    r.rawUpdatePerSec = Math.max(r.rawUpdatePerSec, Math.round(raw * k));
    r.moveEventsPerSec = Math.max(r.moveEventsPerSec, Math.round(moves * k));
    r.coalescedPerSec = Math.max(r.coalescedPerSec, Math.round(coalesced * k));
    raw = moves = coalesced = 0;
    winStart = now;
    onUpdate({ ...r });
  };

  const track = (e: PointerEvent) => {
    r.totalDx += e.movementX;
    r.totalDy += e.movementY;
    r.maxAbsDelta = Math.max(r.maxAbsDelta, Math.abs(e.movementX), Math.abs(e.movementY));
    if (!Number.isInteger(e.movementX) || !Number.isInteger(e.movementY)) r.fractionalDeltas = true;
  };

  const onRaw = (e: Event) => {
    if (document.pointerLockElement !== el) return;
    raw++;
    track(e as PointerEvent);
    roll();
  };
  const onMove = (e: PointerEvent) => {
    if (document.pointerLockElement !== el) return;
    moves++;
    coalesced += e.getCoalescedEvents?.().length ?? 1;
    // Only count deltas here if rawupdate is unavailable, to avoid double counting.
    if (!r.rawUpdateSupported) track(e);
    roll();
  };

  el.addEventListener("pointerrawupdate", onRaw);
  el.addEventListener("pointermove", onMove);

  return {
    setUnadjusted(u: SpikeResult["unadjusted"]) {
      r.unadjusted = u;
      onUpdate({ ...r });
    },
    stop() {
      el.removeEventListener("pointerrawupdate", onRaw);
      el.removeEventListener("pointermove", onMove);
      if (document.pointerLockElement === el) document.exitPointerLock();
      return { ...r };
    },
  };
}

export function describe(r: SpikeResult): string {
  const lines = [
    `Unadjusted (raw) movement: ${r.unadjusted}`,
    `pointerrawupdate supported: ${r.rawUpdateSupported ? "yes" : "no"}`,
    `Peak raw updates/s: ${r.rawUpdatePerSec}`,
    `Peak pointermove/s: ${r.moveEventsPerSec} (coalesced samples/s: ${r.coalescedPerSec})`,
    `Total movement: x ${r.totalDx}, y ${r.totalDy} counts (largest single delta ${r.maxAbsDelta})`,
    `Fractional deltas seen: ${r.fractionalDeltas ? "yes (input is scaled)" : "no"}`,
  ];
  const dist = Math.hypot(r.totalDx, r.totalDy);
  if (dist > 0) {
    // Screen y grows downward; report with up = positive, like a maths angle.
    const angle = (Math.atan2(-r.totalDy, r.totalDx) * 180) / Math.PI;
    lines.push(
      `Movement direction: ${angle >= 0 ? "+" : ""}${angle.toFixed(1)}° (0° = right, +90° = up; ` +
        "only meaningful for one straight movement)",
    );
  }
  const ok = r.unadjusted === "granted" && r.rawUpdateSupported && r.rawUpdatePerSec >= 900;
  lines.push(
    ok
      ? "Verdict: PASS — calibration can read raw input directly in the app."
      : "Verdict: not passed yet. Move the mouse quickly in circles for a few seconds. If it still fails, the Rust Raw Input fallback is needed.",
  );
  return lines.join("\n");
}
