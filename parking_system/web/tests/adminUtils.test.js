import { describe, expect, it } from "vitest";
import { paginateRows } from "../src/utils/table.js";
import { buildCsvFilename } from "../src/utils/csv.js";

describe("admin table pagination helper", () => {
  it("handles empty arrays cleanly", () => {
    expect(paginateRows([], 1, 50)).toEqual({
      totalRows: 0,
      totalPages: 1,
      page: 1,
      pageSize: 50,
      startIndex: 0,
      endIndex: 0,
      startDisplay: 0,
      endDisplay: 0,
      slice: [],
    });
  });

  it("paginates 525 rows smoothly and clamps out-of-range page numbers", () => {
    const rows = Array.from({ length: 525 }, (_, i) => ({ id: i + 1 }));

    const p1 = paginateRows(rows, 1, 50);
    expect(p1.totalPages).toBe(11);
    expect(p1.page).toBe(1);
    expect(p1.startDisplay).toBe(1);
    expect(p1.endDisplay).toBe(50);
    expect(p1.slice).toHaveLength(50);
    expect(p1.slice[0].id).toBe(1);

    const last = paginateRows(rows, 99, 50);
    expect(last.page).toBe(11);
    expect(last.startDisplay).toBe(501);
    expect(last.endDisplay).toBe(525);
    expect(last.slice).toHaveLength(25);
    expect(last.slice[0].id).toBe(501);

    const neg = paginateRows(rows, -3, 25);
    expect(neg.page).toBe(1);
    expect(neg.totalPages).toBe(21);
    expect(neg.slice).toHaveLength(25);
  });

  it("falls back safely on invalid pageSize", () => {
    const rows = Array.from({ length: 12 }, (_, i) => i);
    const res = paginateRows(rows, 1, 0);
    expect(res.pageSize).toBe(50);
    expect(res.slice).toHaveLength(12);
  });
});

describe("CSV filename builder", () => {
  it("builds consistent filenames for every backend dataset", () => {
    expect(buildCsvFilename("bookings", 30)).toBe("smartpark-bookings-30d.csv");
    expect(buildCsvFilename("payments", 7)).toBe("smartpark-payments-7d.csv");
    expect(buildCsvFilename("gate_logs", 90)).toBe("smartpark-gate-logs-90d.csv");
    expect(buildCsvFilename("occupancy", 365)).toBe("smartpark-occupancy-365d.csv");
  });

  it("sanitizes untrusted dataset strings and invalid days inputs", () => {
    expect(buildCsvFilename("../etc/passwd", 30)).toBe("smartpark-etcpasswd-30d.csv");
    expect(buildCsvFilename("bookings", -10)).toBe("smartpark-bookings-30d.csv");
    expect(buildCsvFilename("bookings", 9999)).toBe("smartpark-bookings-365d.csv");
  });
});
