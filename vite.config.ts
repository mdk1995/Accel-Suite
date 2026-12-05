/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// Tauri expects a fixed dev port and no browser auto-open.
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "es2022", outDir: "dist" },
  // The calibration tests run thousands of bootstrap fits; under a parallel
  // run a few take longer than Vitest's 5 s default.
  test: { testTimeout: 30_000 },
});
