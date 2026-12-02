import { describe, expect, it } from "vitest";
import {
  addBusinessDays,
  addMonths,
  assertIsoDate,
  bankHolidays,
  businessDaysBetween,
  isBusinessDay,
} from "../src/calendar.js";

describe("calendar", () => {
  it("knows the Federal Reserve holidays", () => {
    // July 4, 2026 is a Saturday, and the Fed doesn't move Saturday holidays, so it's absent.
    expect([...bankHolidays(2026)].sort()).toEqual([
      "2026-01-01", // New Year's Day
      "2026-01-19", // Martin Luther King Jr. Day
      "2026-02-16", // Washington's Birthday
      "2026-05-25", // Memorial Day
      "2026-06-19", // Juneteenth
      "2026-09-07", // Labor Day
      "2026-10-12", // Columbus Day
      "2026-11-11", // Veterans Day
      "2026-11-26", // Thanksgiving
      "2026-12-25", // Christmas
    ]);
    // Christmas 2027 is a Saturday (not moved); New Year's 2023 was a Sunday -> Monday Jan 2.
    expect(bankHolidays(2027).has("2027-12-24")).toBe(false);
    expect(bankHolidays(2023).has("2023-01-02")).toBe(true);
  });

  it("skips weekends and holidays", () => {
    expect(isBusinessDay("2026-11-26")).toBe(false); // Thanksgiving
    expect(isBusinessDay("2026-11-27")).toBe(true);
    expect(isBusinessDay("2026-11-28")).toBe(false); // Saturday
    expect(addBusinessDays("2026-11-25", 1)).toBe("2026-11-27");
    expect(addBusinessDays("2026-11-27", -1)).toBe("2026-11-25");
    expect(addBusinessDays("2026-11-28", 0)).toBe("2026-11-30");
  });

  it("counts business days with a sign", () => {
    expect(businessDaysBetween("2026-11-25", "2026-11-30")).toBe(2);
    expect(businessDaysBetween("2026-11-30", "2026-11-25")).toBe(-2);
    expect(businessDaysBetween("2026-12-01", "2026-12-01")).toBe(0);
  });

  it("adds months, clamping to month end", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonths("2026-11-15", 3)).toBe("2027-02-15");
  });

  it("rejects impossible dates", () => {
    expect(() => assertIsoDate("2026-02-30")).toThrow();
    expect(() => assertIsoDate("2026-2-3")).toThrow();
  });
});
