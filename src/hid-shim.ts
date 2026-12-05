// A WebHID `HIDDevice` backed by the Rust hidapi session commands, so the
// OpenMouse drivers (written for WebHID in Chrome) run unchanged in the app.
//
// Report-ID conventions follow Chrome on Windows, which OpenMouse is tested on:
// - sendReport / sendFeatureReport take the report ID separately from the data.
// - receiveFeatureReport returns the ID as the first byte for numbered reports
//   and no ID byte for unnumbered ones (ID 0).
// - inputreport events carry the ID in `reportId`, never in `data`.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  type CollectionInfo,
  findReport,
  parseDescriptor,
  reportBytes,
  usesReportIds,
} from "./hid-descriptor";

export interface HidPath {
  path: string;
  usagePage: number;
  usage: number;
  descriptor: number[] | null;
}

interface Opened {
  session: number;
  paths: { path: string; descriptor: number[] }[];
}

interface Tlc {
  path: string;
  info: CollectionInfo;
  numbered: boolean;
}

type Kind = "inputReports" | "outputReports" | "featureReports";

function collectionsFor(p: HidPath): CollectionInfo[] {
  const parsed = p.descriptor?.length ? parseDescriptor(p.descriptor) : [];
  if (parsed.length) return parsed;
  // No descriptor (Windows keeps this collection): report just its usage.
  return [{ usagePage: p.usagePage, usage: p.usage, type: 1, children: [], inputReports: [], outputReports: [], featureReports: [] }];
}

export class TauriHidDevice extends EventTarget {
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  readonly collections: CollectionInfo[];
  oninputreport: ((e: Event) => void) | null = null;

  private tlcs: Tlc[];
  private session: number | null = null;
  private unlisten: UnlistenFn | null = null;
  private opening: Promise<void> | null = null;

  constructor(vendorId: number, productId: number, productName: string, paths: HidPath[]) {
    super();
    this.vendorId = vendorId;
    this.productId = productId;
    this.productName = productName;
    this.tlcs = paths.flatMap((p) =>
      collectionsFor(p).map((info) => ({ path: p.path, info, numbered: usesReportIds(info) })),
    );
    this.collections = this.tlcs.map((t) => t.info);
  }

  get opened(): boolean {
    return this.session !== null;
  }

  async open(): Promise<void> {
    if (this.session !== null) return;
    this.opening ??= (async () => {
      const paths = [...new Set(this.tlcs.map((t) => t.path))];
      const res = await invoke<Opened>("hid_open", { paths });
      const ok = new Set(res.paths.map((p) => p.path));
      this.tlcs = this.tlcs.filter((t) => ok.has(t.path));
      this.session = res.session;
      this.unlisten = await listen<{ session: number; path: string; data: number[] }>("hid-input", (e) => {
        if (e.payload.session === this.session) this.onInput(e.payload.path, e.payload.data);
      });
    })().finally(() => (this.opening = null));
    return this.opening;
  }

  async close(): Promise<void> {
    this.unlisten?.();
    this.unlisten = null;
    if (this.session !== null) await invoke("hid_close", { session: this.session });
    this.session = null;
  }

  async forget(): Promise<void> {
    await this.close();
  }

  async sendReport(reportId: number, data: BufferSource): Promise<void> {
    const t = this.route("outputReports", reportId);
    await invoke("hid_session_write", { session: this.need(), path: t.path, data: [reportId, ...bytesOf(data)] });
  }

  async sendFeatureReport(reportId: number, data: BufferSource): Promise<void> {
    const t = this.route("featureReports", reportId);
    await invoke("hid_session_send_feature", {
      session: this.need(), path: t.path, data: [reportId, ...bytesOf(data)],
    });
  }

  async receiveFeatureReport(reportId: number): Promise<DataView> {
    const t = this.route("featureReports", reportId);
    const report = findReport(t.info, "featureReports", reportId)!;
    const raw = await invoke<number[]>("hid_session_get_feature", {
      session: this.need(), path: t.path, reportId, len: reportBytes(report) + 1,
    });
    const out = Uint8Array.from(reportId === 0 ? raw.slice(1) : raw);
    return new DataView(out.buffer);
  }

  private need(): number {
    if (this.session === null) throw new DOMException("The device must be opened first.", "InvalidStateError");
    return this.session;
  }

  /** The collection that declares this report, as Chrome requires. */
  private route(kind: Kind, reportId: number): Tlc {
    const t = this.tlcs.find((x) => findReport(x.info, kind, reportId));
    if (!t) throw new DOMException(`No collection has ${kind.replace("Reports", "")} report ${reportId}.`, "NotAllowedError");
    return t;
  }

  private onInput(path: string, data: number[]) {
    const t = this.tlcs.find((x) => x.path === path);
    if (!t || !data.length) return;
    const reportId = t.numbered ? data[0] : 0;
    const body = Uint8Array.from(t.numbered ? data.slice(1) : data);
    const ev = Object.assign(new Event("inputreport"), { device: this, reportId, data: new DataView(body.buffer) });
    this.oninputreport?.(ev);
    this.dispatchEvent(ev);
  }
}

function bytesOf(data: BufferSource): number[] {
  if (data instanceof ArrayBuffer) return [...new Uint8Array(data)];
  return [...new Uint8Array(data.buffer, data.byteOffset, data.byteLength)];
}
