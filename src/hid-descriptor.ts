// HID report descriptor parser producing WebHID-shaped collection info
// (`HIDCollectionInfo`), so OpenMouse drivers can inspect report IDs and sizes
// exactly as they would in a browser.

export interface ReportItem {
  reportSize: number;
  reportCount: number;
  usagePage: number;
  usages: number[];
}

export interface ReportInfo {
  reportId: number;
  items: ReportItem[];
}

export interface CollectionInfo {
  usagePage: number;
  usage: number;
  type: number;
  children: CollectionInfo[];
  inputReports: ReportInfo[];
  outputReports: ReportInfo[];
  featureReports: ReportInfo[];
}

type Kind = "inputReports" | "outputReports" | "featureReports";

function newCollection(usagePage: number, usage: number, type: number): CollectionInfo {
  return { usagePage, usage, type, children: [], inputReports: [], outputReports: [], featureReports: [] };
}

/** Parses a descriptor into its top-level collections. */
export function parseDescriptor(bytes: ArrayLike<number>): CollectionInfo[] {
  const top: CollectionInfo[] = [];
  const stack: CollectionInfo[] = [];
  let g = { usagePage: 0, reportSize: 0, reportCount: 0, reportId: 0 };
  const gStack: (typeof g)[] = [];
  let usages: number[] = [];
  let usageMin: number | null = null;

  const add = (kind: Kind) => {
    const c = stack[stack.length - 1];
    if (!c) return;
    let report = c[kind].find((r) => r.reportId === g.reportId);
    if (!report) c[kind].push((report = { reportId: g.reportId, items: [] }));
    report.items.push({ reportSize: g.reportSize, reportCount: g.reportCount, usagePage: g.usagePage, usages });
  };

  let i = 0;
  while (i < bytes.length) {
    const prefix = bytes[i];
    if (prefix === 0xfe) {
      // Long item: skip.
      i += 3 + (bytes[i + 1] ?? 0);
      continue;
    }
    const size = [0, 1, 2, 4][prefix & 3];
    const tag = prefix & 0xfc;
    let data = 0;
    for (let k = 0; k < size; k++) data += (bytes[i + 1 + k] ?? 0) * 2 ** (8 * k);
    i += 1 + size;

    switch (tag) {
      // Main
      case 0x80: add("inputReports"); break;
      case 0x90: add("outputReports"); break;
      case 0xb0: add("featureReports"); break;
      case 0xa0: {
        const u = usages[0] ?? usageMin ?? 0;
        const page = size === 4 && u > 0xffff ? u >>> 16 : g.usagePage;
        const c = newCollection(page, u & 0xffff, data);
        (stack.length ? stack[stack.length - 1].children : top).push(c);
        stack.push(c);
        break;
      }
      case 0xc0: stack.pop(); break;
      // Global
      case 0x04: g.usagePage = data; break;
      case 0x74: g.reportSize = data; break;
      case 0x84: g.reportId = data; break;
      case 0x94: g.reportCount = data; break;
      case 0xa4: gStack.push({ ...g }); break;
      case 0xb4: g = gStack.pop() ?? g; break;
      // Local
      case 0x08: usages.push(data); break;
      case 0x18: usageMin = data; break;
      default: break;
    }
    // Local items reset after every main item.
    if (tag === 0x80 || tag === 0x90 || tag === 0xb0 || tag === 0xa0 || tag === 0xc0) {
      usages = [];
      usageMin = null;
    }
  }
  return top;
}

/** Byte length of a report's payload (without the report ID byte). */
export function reportBytes(r: ReportInfo): number {
  return Math.ceil(r.items.reduce((n, it) => n + it.reportSize * it.reportCount, 0) / 8);
}

/** Whether any report in this collection tree carries a nonzero report ID. */
export function usesReportIds(c: CollectionInfo): boolean {
  const own = [...c.inputReports, ...c.outputReports, ...c.featureReports].some((r) => r.reportId !== 0);
  return own || c.children.some(usesReportIds);
}

/** Finds the report of a kind with this ID anywhere in the tree. */
export function findReport(c: CollectionInfo, kind: Kind, reportId: number): ReportInfo | null {
  const own = c[kind].find((r) => r.reportId === reportId);
  if (own) return own;
  for (const ch of c.children) {
    const r = findReport(ch, kind, reportId);
    if (r) return r;
  }
  return null;
}
