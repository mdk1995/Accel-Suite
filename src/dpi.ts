// Mouse DPI through the OpenMouse protocol drivers.
//
// The drivers are written for WebHID. `TauriHidDevice` gives them the same
// interface over the Rust hidapi commands, so they run unchanged here.

import { invoke } from "@tauri-apps/api/core";
import { clientSupportScore, createSupportedClient, deviceBrand } from "@openmouse/protocol/drivers";
import { TauriHidDevice, type HidPath } from "./hid-shim";

export interface RawHid extends HidPath {
  vendorId: number;
  productId: number;
  manufacturer: string | null;
  product: string | null;
  interfaceNumber: number;
}

export interface Detected {
  name: string;
  vendorId: number;
  productId: number;
  brand: string | null;
  /** Interfaces a driver accepts, best score first; empty when unsupported. */
  devices: TauriHidDevice[];
}

export interface DpiLimits {
  min: number;
  max: number;
  step: number;
  values?: readonly number[];
}

export interface MouseState {
  dpi: number;
  dpiY?: number;
  pollingRateHz?: number;
  limits: DpiLimits;
  canSetDpi: boolean;
}

/** The parts of an OpenMouse client this app uses. */
interface Client {
  open(): Promise<void>;
  close(): Promise<void>;
  readStatus(): Promise<{ dpi: number; dpiY?: number; pollingRateHz?: number; activeProfile?: number | null; activeDpiStage?: number }>;
  setActiveDpiStage?(stage: number): Promise<unknown>;
  setDpi?(dpi: number, dpiY?: number): Promise<number | void>;
  getUiHints?(): { dpiStageEditor?: { minDpi: number; maxDpi: number; stepDpi: number; dpiValues?: readonly number[] } };
}

export async function scanMice(): Promise<Detected[]> {
  const raw = await invoke<RawHid[]>("hid_list");
  // WebHID exposes one HIDDevice per interface; hidapi on Windows lists each
  // top-level collection separately. Group them back together.
  const groups = new Map<string, RawHid[]>();
  for (const d of raw) {
    const key = `${d.vendorId}:${d.productId}:${d.interfaceNumber}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }

  const byMouse = new Map<string, { det: Detected; scored: { device: TauriHidDevice; score: number }[] }>();
  for (const group of groups.values()) {
    const { vendorId, productId, product, manufacturer } = group[0];
    const id = `${vendorId}:${productId}`;
    const device = new TauriHidDevice(vendorId, productId, product ?? "", group);
    const hid = device as unknown as HIDDevice;
    let score = 0;
    let brand: string | null = null;
    try {
      score = clientSupportScore(hid);
      const client = score > 0 ? createSupportedClient(hid) : null;
      if (client) brand = deviceBrand(client);
    } catch {
      score = 0;
    }
    let entry = byMouse.get(id);
    if (!entry) {
      entry = {
        det: { name: [manufacturer, product].filter(Boolean).join(" ") || "Unknown device", vendorId, productId, brand: null, devices: [] },
        scored: [],
      };
      byMouse.set(id, entry);
    }
    if (brand) {
      entry.det.brand ??= brand;
      entry.scored.push({ device, score });
    }
  }
  return [...byMouse.values()]
    .map(({ det, scored }) => ({ ...det, devices: scored.sort((a, b) => b.score - a.score).map((x) => x.device) }))
    .sort((a, b) => Number(!!b.brand) - Number(!!a.brand));
}

/** A connected mouse. Keeps the HID session open until `close()`. */
export class MouseConnection {
  private constructor(
    private client: Client,
    private readonly mouse: Detected,
  ) {}

  /**
   * Opens each interface a driver accepts until one answers a status read. A
   * mouse often has several (Razer's control channel is only on one of them).
   */
  static async connect(d: Detected): Promise<MouseConnection> {
    if (!d.devices.length) throw new Error("No OpenMouse driver supports this mouse.");
    let firstErr: unknown = null;
    for (const device of d.devices) {
      const client = createSupportedClient(device as unknown as HIDDevice) as unknown as Client | null;
      if (!client) continue;
      try {
        await client.open();
        await client.readStatus();
        return new MouseConnection(client, d);
      } catch (err) {
        firstErr ??= err;
        await client.close().catch(() => {});
        await device.close().catch(() => {});
      }
    }
    throw firstErr ?? new Error("No interface of this mouse answered.");
  }

  /**
   * Runs `op`; if it fails, reconnects with a fresh driver and tries once more.
   * Wireless receivers answer empty while the mouse sleeps, and some drivers
   * then stop asking for the rest of the session.
   */
  private async retry<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch {
      await this.close();
      const fresh = await MouseConnection.connect(this.mouse);
      this.client = fresh.client;
      return op();
    }
  }

  async read(): Promise<MouseState> {
    const s = await this.retry(() => this.client.readStatus());
    const ed = this.client.getUiHints?.().dpiStageEditor;
    return {
      dpi: s.dpi,
      dpiY: s.dpiY,
      pollingRateHz: s.pollingRateHz,
      limits: ed
        ? { min: ed.minDpi, max: ed.maxDpi, step: ed.stepDpi, values: ed.dpiValues }
        : { min: 50, max: 64000, step: 1 },
      canSetDpi: typeof this.client.setDpi === "function",
    };
  }

  /** Writes the DPI and returns what the mouse actually took. */
  async setDpi(dpi: number): Promise<number> {
    if (!this.client.setDpi) throw new Error("This mouse's driver can't set DPI.");
    const got: unknown = await this.retry(() => this.client.setDpi!(dpi));
    // MCHOSE saves the new stage value but keeps the sensor on the old one
    // until the active stage changes (or the mouse restarts). Switching to
    // another stage and straight back applies it, like pressing the DPI button
    // twice. Confirmed on hardware.
    if (this.mouse.brand === "MCHOSE" && this.client.setActiveDpiStage) {
      const stage = (await this.client.readStatus()).activeDpiStage;
      if (stage !== undefined) {
        await this.client.setActiveDpiStage(stage === 0 ? 1 : 0);
        await this.client.setActiveDpiStage(stage);
      }
    }
    // Some drivers (MCHOSE, others) return nothing: ask the mouse instead.
    return typeof got === "number" ? got : (await this.client.readStatus()).dpi;
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => {});
  }
}

/** Nearest allowed DPI for the limits (exact values win over range and step). */
export function snapDpi(v: number, l: DpiLimits): number {
  if (l.values?.length) return l.values.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
  const clamped = Math.min(l.max, Math.max(l.min, v));
  return Math.round((clamped - l.min) / l.step) * l.step + l.min;
}

export const hex = (n: number) => n.toString(16).padStart(4, "0");
