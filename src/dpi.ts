// Mouse detection via the OpenMouse protocol library.
//
// OpenMouse drivers expect a WebHID `HIDDevice`. We build a read-only stand-in
// from the Rust hidapi listing so `createSupportedClient` can tell us which
// driver matches. Its I/O methods deliberately refuse: writing DPI needs a
// full WebHID adapter (persistent input-report reader, report-ID routing per
// collection) that must be hardware-tested before it touches mouse firmware.

import { invoke } from "@tauri-apps/api/core";
import { createSupportedClient, deviceBrand } from "@openmouse/protocol/drivers";

export interface RawHid {
  path: string;
  vendorId: number;
  productId: number;
  manufacturer: string | null;
  product: string | null;
  usagePage: number;
  usage: number;
  interfaceNumber: number;
}

export interface Detected {
  name: string;
  vendorId: number;
  productId: number;
  brand: string | null;
}

function notYet(): never {
  throw new Error("Device I/O is not enabled in this build.");
}

function standIn(group: RawHid[]): HIDDevice {
  const first = group[0];
  const collections = group.map((g) => ({
    usagePage: g.usagePage,
    usage: g.usage,
    type: 1,
    children: [],
    inputReports: [],
    outputReports: [],
    featureReports: [],
  }));
  const dev = {
    opened: false,
    vendorId: first.vendorId,
    productId: first.productId,
    productName: first.product ?? "",
    collections,
    oninputreport: null,
    open: async () => notYet(),
    close: async () => {},
    forget: async () => {},
    sendReport: async () => notYet(),
    sendFeatureReport: async () => notYet(),
    receiveFeatureReport: async () => notYet(),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  };
  return dev as unknown as HIDDevice;
}

export async function scanMice(): Promise<Detected[]> {
  const raw = await invoke<RawHid[]>("hid_list");
  // WebHID exposes one HIDDevice per physical interface; hidapi on Windows
  // lists each top-level collection separately. Group them back together.
  const groups = new Map<string, RawHid[]>();
  for (const d of raw) {
    const key = `${d.vendorId}:${d.productId}:${d.interfaceNumber}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }

  const seen = new Map<string, Detected>();
  for (const group of groups.values()) {
    const { vendorId, productId, product, manufacturer } = group[0];
    const id = `${vendorId}:${productId}`;
    let brand: string | null = null;
    try {
      const client = createSupportedClient(standIn(group));
      if (client) brand = deviceBrand(client);
    } catch {
      // A driver that touches the device during create() is treated as unknown.
    }
    const prev = seen.get(id);
    if (!prev || (!prev.brand && brand)) {
      seen.set(id, {
        name: [manufacturer, product].filter(Boolean).join(" ") || "Unknown device",
        vendorId,
        productId,
        brand,
      });
    }
  }
  return [...seen.values()].sort((a, b) => Number(!!b.brand) - Number(!!a.brand));
}

export const hex = (n: number) => n.toString(16).padStart(4, "0");
