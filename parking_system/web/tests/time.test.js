import { describe, expect, it } from "vitest";
import {
  formatLocalDateTime,
  formatLocalTimeOnly,
  formatTimeWindow,
  utcIsoToZonedInputs,
  zonedInputToUtcIso,
} from "../src/utils/time.js";

describe("time utilities (Asia/Kolkata independent of host TZ)", () => {
  it("formats UTC ISO timestamps in Asia/Kolkata", () => {
    expect(formatLocalDateTime("2026-12-01T14:00:00+00:00")).toBe("2026-12-01 19:30 IST");
    expect(formatLocalDateTime("2026-12-01T18:45:09Z", "Asia/Kolkata", true)).toBe(
      "2026-12-02 00:15:09 IST"
    );
    expect(formatLocalTimeOnly("2026-12-01T00:05:00Z")).toBe("05:35");
  });

  it("handles null/invalid ISO inputs gracefully", () => {
    expect(formatLocalDateTime(null)).toBe("—");
    expect(formatLocalDateTime("")).toBe("—");
    expect(formatLocalDateTime("not-a-date")).toBe("—");
  });

  it("formats same-day and cross-day windows", () => {
    expect(formatTimeWindow("2026-12-01T09:30:00Z", "2026-12-01T11:30:00Z")).toBe("15:00–17:00");
    expect(formatTimeWindow("2026-12-01T18:00:00Z", "2026-12-01T20:00:00Z")).toBe(
      "12-01 23:30–12-02 01:30"
    );
  });

  it("converts DISPLAY_TZ wall-clock input to explicit UTC ISO offset", () => {
    const utcIso = zonedInputToUtcIso("2026-12-01", "19:30", "Asia/Kolkata");
    expect(utcIso).toBe("2026-12-01T14:00:00.000Z");
    expect(utcIso.endsWith("Z")).toBe(true);
    expect(utcIsoToZonedInputs(utcIso, "Asia/Kolkata")).toEqual({
      date: "2026-12-01",
      time: "19:30",
    });
  });

  it("resolves DST timezones accurately regardless of host TZ", () => {
    // Winter EST (-05:00)
    expect(zonedInputToUtcIso("2026-01-15", "10:00", "America/New_York")).toBe(
      "2026-01-15T15:00:00.000Z"
    );
    // Summer EDT (-04:00)
    expect(zonedInputToUtcIso("2026-07-15", "10:00", "America/New_York")).toBe(
      "2026-07-15T14:00:00.000Z"
    );
  });

  it("rejects malformed date or time inputs", () => {
    expect(() => zonedInputToUtcIso("2026/12/01", "10:00")).toThrow();
    expect(() => zonedInputToUtcIso("2026-12-01", "25:00")).toThrow();
  });
});
