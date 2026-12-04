import { describe, expect, it } from "vitest";
import { formatRs } from "../src/utils/money.js";

describe("money formatting", () => {
  it("formats whole rupees with Rs prefix and commas", () => {
    expect(formatRs(0)).toBe("Rs 0");
    expect(formatRs(35)).toBe("Rs 35");
    expect(formatRs(1234)).toBe("Rs 1,234");
    expect(formatRs(123456)).toBe("Rs 1,23,456");
  });

  it("rounds fractional numbers and handles negatives/nulls", () => {
    expect(formatRs(19.6)).toBe("Rs 20");
    expect(formatRs(-50)).toBe("-Rs 50");
    expect(formatRs(null)).toBe("—");
    expect(formatRs(undefined)).toBe("—");
    expect(formatRs(Number.NaN)).toBe("—");
  });
});
