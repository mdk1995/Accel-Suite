// Test settings and unit conversions for the directional calibration test.

/**
 * How an FOV number is interpreted:
 * - source43:   horizontal FOV measured at 4:3, widened to the actual screen (Source/CS2/Apex "fov").
 * - horizontal: horizontal FOV at the actual screen aspect.
 * - vertical:   vertical FOV.
 */
export type FovType = "source43" | "horizontal" | "vertical";

export interface GamePreset {
  id: string;
  name: string;
  /** Degrees of rotation per count at in-game sensitivity 1. */
  yaw: number;
  /** Default FOV for the preset; the user can change it. */
  fov: number;
  fovType: FovType;
}

// Common engine yaw values (degrees per count at sens 1).
export const GAME_PRESETS: GamePreset[] = [
  { id: "source", name: "CS2 / Apex / Source games", yaw: 0.022, fov: 90, fovType: "source43" },
  { id: "valorant", name: "Valorant", yaw: 0.07, fov: 103, fovType: "horizontal" },
  { id: "overwatch", name: "Overwatch 2", yaw: 0.0066, fov: 103, fovType: "horizontal" },
  { id: "fortnite", name: "Fortnite", yaw: 0.5555, fov: 80, fovType: "vertical" },
];

export const FOV_RANGE = { min: 60, max: 120 };

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Vertical FOV in degrees for the renderer, given the screen aspect (w/h). */
export function verticalFov(fov: number, type: FovType, aspect: number): number {
  switch (type) {
    case "vertical":
      return fov;
    case "horizontal":
      return deg(2 * Math.atan(Math.tan(rad(fov) / 2) / aspect));
    case "source43":
      return deg(2 * Math.atan(Math.tan(rad(fov) / 2) * 0.75));
  }
}

/** Horizontal FOV in degrees actually shown on a screen with this aspect. */
export function horizontalFovOnScreen(fov: number, type: FovType, aspect: number): number {
  return deg(2 * Math.atan(Math.tan(rad(verticalFov(fov, type, aspect)) / 2) * aspect));
}

export type TestLength = "quick" | "standard" | "thorough";
export type TargetSize = "small" | "medium" | "large";

export interface TestSettings {
  presetId: string;
  gameSens: number;
  dpi: number;
  length: TestLength;
  targetSize: TargetSize;
  targetColor: string;
  fov: number;
  fovType: FovType;
  /** Max frames per second; 0 = uncapped. */
  fpsCap: number;
}

export const FPS_CAP_RANGE = { min: 30, max: 10000 };

export const DEFAULT_SETTINGS: TestSettings = {
  fpsCap: 1000,
  presetId: "source",
  gameSens: 1.0,
  dpi: 800,
  fov: 90,
  fovType: "source43",
  length: "standard",
  targetSize: "medium",
  targetColor: "#ffb000", // amber: readable for common colour-vision deficiencies
};

/** Colour-blind-safe target colours (Okabe–Ito based). */
export const TARGET_COLORS: { name: string; value: string }[] = [
  { name: "Amber", value: "#ffb000" },
  { name: "Sky blue", value: "#56b4e9" },
  { name: "White", value: "#ffffff" },
  { name: "Vermillion", value: "#d55e00" },
];

/** Target angular radius in degrees. */
export const TARGET_RADIUS_DEG: Record<TargetSize, number> = {
  small: 1.0,
  medium: 1.6,
  large: 2.6,
};

/** Repetitions per (direction, distance) pair. */
export const REPS: Record<TestLength, number> = { quick: 3, standard: 5, thorough: 10 };

export const DIRECTIONS_DEG = [0, 45, 90, 135, 180, 225, 270, 315]; // 0 = right, 90 = up
export const DISTANCES_DEG = [15, 35];
export const WARMUP_DISTANCE_DEG = 25;

export function degPerCount(s: TestSettings): number {
  const preset = GAME_PRESETS.find((p) => p.id === s.presetId) ?? GAME_PRESETS[0];
  return preset.yaw * s.gameSens;
}

/** Centimetres of mouse travel for a full 360° turn. */
export function cmPer360(s: TestSettings): number {
  const counts = 360 / degPerCount(s);
  return (counts / s.dpi) * 2.54;
}

export function validateSettings(s: TestSettings): string | null {
  if (!(s.gameSens > 0 && s.gameSens < 1000)) return "Game sensitivity must be a positive number.";
  if (!(s.dpi >= 50 && s.dpi <= 64000)) return "DPI must be between 50 and 64000.";
  if (!(s.fov >= FOV_RANGE.min && s.fov <= FOV_RANGE.max)) return `FOV must be between ${FOV_RANGE.min} and ${FOV_RANGE.max}.`;
  if (s.fpsCap !== 0 && !(s.fpsCap >= FPS_CAP_RANGE.min && s.fpsCap <= FPS_CAP_RANGE.max)) {
    return `FPS cap must be between ${FPS_CAP_RANGE.min} and ${FPS_CAP_RANGE.max}, or unlimited.`;
  }
  const cm = cmPer360(s);
  if (cm < 5 || cm > 400) return `That works out to ${cm.toFixed(1)} cm/360°, which is outside the supported range of 5 to 400 cm.`;
  return null;
}
