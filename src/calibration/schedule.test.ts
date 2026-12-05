import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS, DIRECTIONS_DEG, DISTANCES_DEG, REPS, cmPer360, degPerCount, horizontalFovOnScreen,
  validateSettings, verticalFov,
} from "./config";
import { angleBetween, applyDelta, buildSchedule, maxDrift, shotError, targetView, viewToVector } from "./schedule";

describe("FOV", () => {
  it("Source fov 90 (4:3) gives the known 73.74° vertical and 106.26° on 16:9", () => {
    expect(verticalFov(90, "source43", 16 / 9)).toBeCloseTo(73.74, 1);
    expect(horizontalFovOnScreen(90, "source43", 16 / 9)).toBeCloseTo(106.26, 1);
    expect(horizontalFovOnScreen(90, "source43", 4 / 3)).toBeCloseTo(90, 5);
  });

  it("horizontal and vertical types round-trip", () => {
    expect(horizontalFovOnScreen(103, "horizontal", 16 / 9)).toBeCloseTo(103, 5);
    expect(verticalFov(70, "vertical", 21 / 9)).toBe(70);
  });

  it("validates the FPS cap (0 = unlimited)", () => {
    expect(validateSettings({ ...DEFAULT_SETTINGS, fpsCap: 0 })).toBeNull();
    expect(validateSettings({ ...DEFAULT_SETTINGS, fpsCap: 240 })).toBeNull();
    expect(validateSettings({ ...DEFAULT_SETTINGS, fpsCap: 10 })).not.toBeNull();
    expect(DEFAULT_SETTINGS.fpsCap).toBe(1000);
  });

  it("rejects FOV outside 60–120", () => {
    expect(validateSettings({ ...DEFAULT_SETTINGS, fov: 121 })).not.toBeNull();
    expect(validateSettings({ ...DEFAULT_SETTINGS, fov: 120 })).toBeNull();
  });
});

describe("hand drift", () => {
  it("stays bounded across many seeds and every test length", () => {
    for (const len of ["quick", "standard", "thorough"] as const) {
      for (let seed = 1; seed <= 200; seed++) {
        expect(maxDrift(buildSchedule(len, seed))).toBeLessThan(75);
      }
    }
  });
});

describe("shotError", () => {
  const home = { yaw: 0, pitch: 0 };
  it("splits error into overshoot and sideways", () => {
    // Target 15° right; shot lands at 17° right, 1° up.
    const e = shotError(home, { yaw: 15, pitch: 0 }, { yaw: 17, pitch: 1 });
    expect(e.along).toBeCloseTo(2);
    expect(e.across).toBeCloseTo(1);
  });
  it("undershoot is negative, for any direction", () => {
    // Target 35° down-left; shot stops at 80% of the way.
    const t = targetView({ index: 0, warmup: false, directionDeg: 225, distanceDeg: 35 });
    const e = shotError(home, t, { yaw: t.yaw * 0.8, pitch: t.pitch * 0.8 });
    expect(e.along).toBeCloseTo(-7);
    expect(e.across).toBeCloseTo(0);
  });
});

describe("buildSchedule", () => {
  it("has one warm-up per direction, then balanced blocks", () => {
    const s = buildSchedule("standard", 42);
    const warm = s.filter((t) => t.warmup);
    const meas = s.filter((t) => !t.warmup);
    expect(warm.map((t) => t.directionDeg).sort((a, b) => a - b)).toEqual(DIRECTIONS_DEG);
    expect(meas).toHaveLength(DIRECTIONS_DEG.length * DISTANCES_DEG.length * REPS.standard);
    // Every block of 16 contains every (direction, distance) pair exactly once.
    const block = DIRECTIONS_DEG.length * DISTANCES_DEG.length;
    for (let i = 0; i < meas.length; i += block) {
      const keys = new Set(meas.slice(i, i + block).map((t) => `${t.directionDeg}/${t.distanceDeg}`));
      expect(keys.size).toBe(block);
    }
    expect(s.map((t) => t.index)).toEqual(s.map((_, i) => i));
  });

  it("is reproducible from its seed and varies between seeds", () => {
    expect(buildSchedule("quick", 7)).toEqual(buildSchedule("quick", 7));
    expect(buildSchedule("quick", 7)).not.toEqual(buildSchedule("quick", 8));
  });
});

describe("view math", () => {
  it("maps screen directions to yaw/pitch", () => {
    const right = targetView({ index: 0, warmup: false, directionDeg: 0, distanceDeg: 15 });
    const up = targetView({ index: 0, warmup: false, directionDeg: 90, distanceDeg: 15 });
    expect(right.yaw).toBeCloseTo(15);
    expect(right.pitch).toBeCloseTo(0);
    expect(up.yaw).toBeCloseTo(0);
    expect(up.pitch).toBeCloseTo(15);
  });

  it("straight ahead looks down -Z, positive yaw looks right (+X)", () => {
    const [x0, , z0] = viewToVector({ yaw: 0, pitch: 0 });
    expect(x0).toBeCloseTo(0);
    expect(z0).toBeCloseTo(-1);
    expect(viewToVector({ yaw: 90, pitch: 0 })[0]).toBeCloseTo(1);
    expect(viewToVector({ yaw: 0, pitch: 90 })[1]).toBeCloseTo(1);
  });

  it("measures angles between views", () => {
    expect(angleBetween({ yaw: 0, pitch: 0 }, { yaw: 35, pitch: 0 })).toBeCloseTo(35);
    expect(angleBetween({ yaw: 0, pitch: 0 }, { yaw: 0, pitch: -15 })).toBeCloseTo(15);
  });

  it("applies mouse deltas: right turns right, down looks down, pitch clamps", () => {
    const v = applyDelta({ yaw: 0, pitch: 0 }, 100, 50, 0.022);
    expect(v.yaw).toBeCloseTo(2.2);
    expect(v.pitch).toBeCloseTo(-1.1);
    expect(applyDelta({ yaw: 0, pitch: 0 }, 0, -1e6, 0.022).pitch).toBe(89);
  });
});

describe("settings", () => {
  it("computes cm/360 (CS2 sens 1 @ 800 DPI ≈ 52 cm)", () => {
    expect(degPerCount(DEFAULT_SETTINGS)).toBeCloseTo(0.022);
    expect(cmPer360(DEFAULT_SETTINGS)).toBeCloseTo(51.95, 1);
  });

  it("rejects nonsense", () => {
    expect(validateSettings(DEFAULT_SETTINGS)).toBeNull();
    expect(validateSettings({ ...DEFAULT_SETTINGS, gameSens: 0 })).not.toBeNull();
    expect(validateSettings({ ...DEFAULT_SETTINGS, dpi: 10 })).not.toBeNull();
    expect(validateSettings({ ...DEFAULT_SETTINGS, gameSens: 100 })).not.toBeNull(); // ~0.5 cm/360
  });
});
