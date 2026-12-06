import { describe, expect, it } from "vitest";
import { formatBytes, formatDayLabel, formatRowTime, initials, roomTitle, typingLabel } from "../src/format";

const noon = (day: number, month = 2, year = 2030): number => Date.UTC(year, month, day, 12);

describe("formatDayLabel", () => {
  it("says Today and Yesterday", () => {
    expect(formatDayLabel("2030-03-05", noon(5))).toBe("Today");
    expect(formatDayLabel("2030-03-04", noon(5))).toBe("Yesterday");
  });

  it("spells out an older day with its weekday, and adds the year for another year", () => {
    expect(formatDayLabel("2030-03-01", noon(5))).toMatch(/Friday/);
    expect(formatDayLabel("2030-03-01", noon(5))).not.toMatch(/2030/);
    expect(formatDayLabel("2029-12-24", noon(5))).toMatch(/2029/);
  });
});

describe("formatRowTime", () => {
  it("shows the time today, then Yesterday, then the weekday, then the date", () => {
    expect(formatRowTime(noon(5), noon(5) + 60_000)).toMatch(/\d/);
    expect(formatRowTime(noon(4), noon(5))).toBe("Yesterday");
    expect(formatRowTime(noon(1), noon(5))).toMatch(/^[A-Za-z]{3}/);
    expect(formatRowTime(noon(1, 0), noon(5))).toMatch(/Jan/);
    expect(formatRowTime(noon(1, 0, 2029), noon(5))).toMatch(/2029/);
  });
});

describe("formatBytes", () => {
  it("scales to the unit", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(412_000)).toBe("412 kB");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
  });
});

describe("roomTitle", () => {
  it("uses the name, else the other members, else a placeholder", () => {
    const members = [
      { userId: "user1", displayName: "Ada", avatarUrl: null, subject: "ada", role: "member" },
      { userId: "user2", displayName: "Bo", avatarUrl: null, subject: "bo", role: "member" },
    ];
    expect(roomTitle({ name: "Team", members })).toBe("Team");
    expect(roomTitle({ name: " ", members }, "user1")).toBe("Bo");
    expect(roomTitle({ name: null, members })).toBe("Ada, Bo");
    expect(roomTitle({ name: null, members: [] })).toBe("Conversation");
  });
});

describe("initials", () => {
  it("takes the first and last words' first letters", () => {
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("ada")).toBe("A");
    expect(initials("Ada Byron Lovelace")).toBe("AL");
    expect(initials("  ")).toBe("?");
  });
});

describe("typingLabel", () => {
  it("uses are for several", () => {
    const user = (displayName: string, i: number) => ({ userId: `user${i}`, displayName, avatarUrl: null });
    expect(typingLabel([user("Ada", 1)])).toBe("Ada is typing");
    expect(typingLabel([user("Ada", 1), user("Bo", 2)])).toBe("Ada and Bo are typing");
  });
});
