import { describe, expect, it } from "vitest";
import type { Member } from "@narada/core";
import { presenceLabel } from "../src/presence-label";

const member = (userId: string, displayName: string): Member => ({ userId, subject: `subject-${userId}`, role: "member", displayName, avatarUrl: null });
const bo = member("user2", "Bo");
const cy = member("user3", "Cy");
const di = member("user4", "Di");

describe("presenceLabel", () => {
  it("says nothing for a room with nobody else", () => {
    expect(presenceLabel([], {})).toBe("");
  });

  it("names the other person of a direct chat and how they are", () => {
    expect(presenceLabel([bo], { user2: "online" })).toBe("Bo is online");
    expect(presenceLabel([bo], { user2: "idle" })).toBe("Bo is idle");
    expect(presenceLabel([bo], { user2: "dnd" })).toBe("Bo is busy");
    expect(presenceLabel([bo], { user2: "offline" })).toBe("Bo is offline");
  });

  it("calls a user the server did not report offline", () => {
    expect(presenceLabel([bo], {})).toBe("Bo is offline");
  });

  it("does not leave a blank name in the sentence", () => {
    expect(presenceLabel([member("user2", "")], { user2: "online" })).toBe("Someone is online");
  });

  it("counts the members online in a group", () => {
    expect(presenceLabel([bo, cy, di], { user2: "online", user3: "idle" })).toBe("1 of 3 online");
    expect(presenceLabel([bo, cy], {})).toBe("0 of 2 online");
  });
});
