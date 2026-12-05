import { describe, expect, it } from "vitest";
import { hexToOklch } from "./color";
import { BUILT_IN, accentParams, exportTheme, importTheme, parseTheme, upsertSaved } from "./theme";

describe("hexToOklch", () => {
  it("matches published OKLCH values", () => {
    // sRGB red is oklch(0.628 0.2577 29.23) in the CSS Color 4 reference.
    const [l, c, h] = hexToOklch("#ff0000");
    expect(l).toBeCloseTo(0.628, 3);
    expect(c).toBeCloseTo(0.2577, 3);
    expect(h).toBeCloseTo(29.23, 1);
    const [lw, cw] = hexToOklch("#ffffff");
    expect(lw).toBeCloseTo(1, 3);
    expect(cw).toBeLessThan(1e-4);
  });
});

describe("accentParams", () => {
  it("keeps chroma in the signal range (0.12–0.2), whatever the input", () => {
    for (const hex of ["#172739", "#808080", "#ff0000", "#00ff66", "#2f7fd8"]) {
      const { chroma } = accentParams(hex);
      expect(chroma).toBeGreaterThanOrEqual(0.12);
      expect(chroma).toBeLessThanOrEqual(0.2);
    }
  });
  it("keeps the hue of a very dark accent (the user's #172739 is navy)", () => {
    expect(accentParams("#172739").hue).toBeGreaterThan(240);
    expect(accentParams("#172739").hue).toBeLessThan(265);
  });
});

describe("parseTheme / import / export", () => {
  it("accepts every built-in", () => {
    for (const t of BUILT_IN) expect(typeof parseTheme(t)).toBe("object");
  });

  it("round-trips through text", () => {
    const t = BUILT_IN[2];
    expect(importTheme(exportTheme(t))).toEqual(t);
  });

  it("rejects bad input with a specific message", () => {
    expect(importTheme("not json")).toMatch(/isn't valid theme text/);
    expect(parseTheme({ name: "", scheme: "light", accent: "#000000", tint: 1, contrast: "standard" })).toMatch(/name/);
    expect(parseTheme({ name: "x", scheme: "blue", accent: "#000000", tint: 1, contrast: "standard" })).toMatch(/scheme/);
    expect(parseTheme({ name: "x", scheme: "light", accent: "red", tint: 1, contrast: "standard" })).toMatch(/accent/);
    expect(parseTheme({ name: "x", scheme: "light", accent: "#000000", tint: 5, contrast: "standard" })).toMatch(/tint/);
    expect(parseTheme({ name: "x", scheme: "light", accent: "#000000", tint: 1, contrast: "max" })).toMatch(/contrast/);
  });

  it("drops unknown fields and normalises the colour", () => {
    const t = parseTheme({ name: " Mine ", scheme: "dark", accent: "#ABCDEF", tint: 0.5, contrast: "high", css: "body{}" });
    expect(t).toEqual({ name: "Mine", scheme: "dark", accent: "#abcdef", tint: 0.5, contrast: "high" });
  });
});

describe("upsertSaved", () => {
  const mine = { name: "Mine", scheme: "dark" as const, accent: "#abcdef", tint: 1, contrast: "standard" as const };
  it("adds, replaces by name (case-insensitive), and sorts", () => {
    const a = upsertSaved([], mine) as typeof mine[];
    const b = upsertSaved(a, { ...mine, name: "mine", tint: 2 }) as typeof mine[];
    expect(b).toHaveLength(1);
    expect(b[0].tint).toBe(2);
    const c = upsertSaved(b, { ...mine, name: "Alpha" }) as typeof mine[];
    expect(c.map((t) => t.name)).toEqual(["Alpha", "mine"]);
  });
  it("reserves built-in names", () => {
    expect(upsertSaved([], { ...mine, name: "sky" })).toMatch(/built-in/);
  });
});
