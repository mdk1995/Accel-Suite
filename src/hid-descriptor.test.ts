import { describe, expect, it } from "vitest";
import { findReport, parseDescriptor, reportBytes, usesReportIds } from "./hid-descriptor";

describe("parseDescriptor", () => {
  it("reads an unnumbered 90-byte vendor feature report (Razer style)", () => {
    const d = [
      0x06, 0x00, 0xff, // Usage Page (vendor 0xFF00)
      0x09, 0x02,       // Usage 2
      0xa1, 0x01,       // Collection (Application)
      0x75, 0x08,       //   Report Size 8
      0x95, 0x5a,       //   Report Count 90
      0x09, 0x02,
      0xb1, 0x02,       //   Feature
      0xc0,
    ];
    const [c] = parseDescriptor(d);
    expect(c.usagePage).toBe(0xff00);
    expect(c.usage).toBe(2);
    expect(usesReportIds(c)).toBe(false);
    const r = findReport(c, "featureReports", 0)!;
    expect(reportBytes(r)).toBe(90);
  });

  it("separates numbered input, output and feature reports, including nested collections", () => {
    const d = [
      0x05, 0x01, 0x09, 0x02, 0xa1, 0x01, // Generic Desktop / Mouse, Application
      0x85, 0x01,                         //   Report ID 1
      0x09, 0x01, 0xa1, 0x00,             //   Pointer, Physical
      0x75, 0x10, 0x95, 0x02, 0x81, 0x06, //     Input 2×16 bits
      0xc0,
      0x06, 0x01, 0xff,                   //   Vendor page
      0x85, 0x05, 0x75, 0x08, 0x95, 0x10, 0x91, 0x02, // Output report 5, 16 bytes
      0x85, 0x06, 0x95, 0x40, 0xb1, 0x02, //   Feature report 6, 64 bytes
      0xc0,
    ];
    const [c] = parseDescriptor(d);
    expect(c.usagePage).toBe(1);
    expect(usesReportIds(c)).toBe(true);
    expect(c.children[0].inputReports[0]).toMatchObject({ reportId: 1 });
    expect(reportBytes(c.children[0].inputReports[0])).toBe(4);
    expect(reportBytes(findReport(c, "outputReports", 5)!)).toBe(16);
    expect(reportBytes(findReport(c, "featureReports", 6)!)).toBe(64);
    expect(findReport(c, "featureReports", 5)).toBeNull();
  });
});
