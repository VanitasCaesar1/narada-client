import { describe, expect, it, vi } from "vitest";
import {
  GROUP_GAP_MS,
  bubbleCorners,
  createDraftStore,
  dayKey,
  groupPositions,
  groupsWith,
  replySnippet,
  sameDay,
  startsDay,
  threadItems,
} from "../src";
import { MINUTE, message } from "./messages";

const noon = Date.UTC(2030, 2, 5, 12, 0, 0);
const at = (minutes: number, over: Parameters<typeof message>[0] = {}): ReturnType<typeof message> =>
  message({ createdAt: noon + minutes * MINUTE, ...over });
const user2 = { userId: "user2", displayName: "Grace", avatarUrl: null };

describe("grouping", () => {
  it("groups messages of the same sender no more than 5 minutes apart", () => {
    const a = at(0);
    expect(groupsWith(a, at(5))).toBe(true);
    expect(groupsWith(a, at(5, { createdAt: noon + GROUP_GAP_MS + 1 }))).toBe(false);
    expect(GROUP_GAP_MS).toBe(5 * MINUTE);
  });

  it("splits a group when the sender changes, even for a single message in between", () => {
    const list = [at(0), at(1), at(2, { sender: user2 }), at(3), at(4)];
    expect(groupPositions(list)).toEqual(["first", "last", "single", "first", "last"]);
  });

  it("measures the gap between neighbors, so a long chat of quick messages is one group", () => {
    const list = [at(0), at(4), at(8), at(12)];
    expect(groupPositions(list)).toEqual(["first", "middle", "middle", "last"]);
  });

  it("splits at a gap above 5 minutes", () => {
    expect(groupPositions([at(0), at(1), at(7), at(8)])).toEqual(["first", "last", "first", "last"]);
  });

  it("never groups a system message, with another one or with a user's", () => {
    const list = [at(0), at(1, { type: "system" }), at(2, { type: "system" }), at(3)];
    expect(groupPositions(list)).toEqual(["single", "single", "single", "single"]);
  });

  it("handles an empty and a one-message list", () => {
    expect(groupPositions([])).toEqual([]);
    expect(groupPositions([at(0)])).toEqual(["single"]);
  });

  it("does not group across midnight even inside 5 minutes", () => {
    const before = message({ createdAt: Date.UTC(2030, 2, 5, 23, 58) });
    const after = message({ createdAt: Date.UTC(2030, 2, 6, 0, 2) });
    expect(groupsWith(before, after, { timeZone: "UTC" })).toBe(false);
    // the same two messages are one local day in a zone where midnight falls elsewhere
    expect(groupsWith(before, after, { timeZone: "Asia/Kolkata" })).toBe(true);
  });
});

describe("corners", () => {
  it("joins the sender's side where a neighbor is", () => {
    const joined = "bubbleJoined";
    expect(bubbleCorners("single", true)).toEqual({ topStart: "bubble", topEnd: "bubble", bottomStart: "bubble", bottomEnd: "bubble" });
    expect(bubbleCorners("first", true)).toEqual({ topStart: "bubble", topEnd: "bubble", bottomStart: "bubble", bottomEnd: joined });
    expect(bubbleCorners("middle", true)).toEqual({ topStart: "bubble", topEnd: joined, bottomStart: "bubble", bottomEnd: joined });
    expect(bubbleCorners("last", true)).toEqual({ topStart: "bubble", topEnd: joined, bottomStart: "bubble", bottomEnd: "bubble" });
  });

  it("uses the other side for messages of other people", () => {
    const joined = "bubbleJoined";
    expect(bubbleCorners("first", false)).toEqual({ topStart: "bubble", topEnd: "bubble", bottomStart: joined, bottomEnd: "bubble" });
    expect(bubbleCorners("middle", false)).toEqual({ topStart: joined, topEnd: "bubble", bottomStart: joined, bottomEnd: "bubble" });
    expect(bubbleCorners("last", false)).toEqual({ topStart: joined, topEnd: "bubble", bottomStart: "bubble", bottomEnd: "bubble" });
    expect(bubbleCorners("single", false)).toEqual({ topStart: "bubble", topEnd: "bubble", bottomStart: "bubble", bottomEnd: "bubble" });
  });
});

describe("day separators", () => {
  it("names a day by its calendar date in the zone asked for", () => {
    const t = Date.UTC(2030, 2, 5, 23, 30);
    expect(dayKey(t, "UTC")).toBe("2030-03-05");
    expect(dayKey(t, "Asia/Kolkata")).toBe("2030-03-06");
    expect(dayKey(t, "America/Los_Angeles")).toBe("2030-03-05");
  });

  it("follows the local zone when none is given", () => {
    const local = new Date(2030, 2, 5, 23, 59, 59);
    const next = new Date(2030, 2, 6, 0, 0, 1);
    expect(dayKey(local.getTime())).toBe("2030-03-05");
    expect(sameDay(local.getTime(), next.getTime())).toBe(false);
    expect(sameDay(local.getTime(), new Date(2030, 2, 5, 0, 0, 0).getTime())).toBe(true);
  });

  it("is the same day for every hour in a zone that has a daylight saving change", () => {
    const zone = "America/New_York";
    // 2030-03-10 has 23 hours there
    expect(sameDay(Date.UTC(2030, 2, 10, 5, 30), Date.UTC(2030, 2, 11, 3, 30), zone)).toBe(true);
    expect(sameDay(Date.UTC(2030, 2, 10, 4, 30), Date.UTC(2030, 2, 10, 5, 30), zone)).toBe(false);
  });

  it("starts a day for the first message and after a day change", () => {
    expect(startsDay(undefined, noon, "UTC")).toBe(true);
    expect(startsDay(noon, noon + MINUTE, "UTC")).toBe(false);
    expect(startsDay(noon, noon + 24 * 60 * MINUTE, "UTC")).toBe(true);
  });

  it("puts a separator before the first message of each day, across midnight", () => {
    const list = [
      message({ createdAt: Date.UTC(2030, 2, 5, 23, 57) }),
      message({ createdAt: Date.UTC(2030, 2, 5, 23, 59) }),
      message({ createdAt: Date.UTC(2030, 2, 6, 0, 1) }),
      message({ createdAt: Date.UTC(2030, 2, 8, 9, 0) }),
    ];
    const items = threadItems(list, { timeZone: "UTC" });
    expect(items.map((i) => (i.kind === "day" ? i.day : `${i.kind}:${i.position}`))).toEqual([
      "2030-03-05",
      "message:first",
      "message:last",
      "2030-03-06",
      "message:single",
      "2030-03-08",
      "message:single",
    ]);
    const days = items.filter((i) => i.kind === "day");
    expect(days.map((d) => d.at)).toEqual([list[0]?.createdAt, list[2]?.createdAt, list[3]?.createdAt]);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
  });

  it("moves the separators with the time zone", () => {
    const list = [message({ createdAt: Date.UTC(2030, 2, 5, 18, 0) }), message({ createdAt: Date.UTC(2030, 2, 5, 20, 0) })];
    expect(threadItems(list, { timeZone: "UTC" }).filter((i) => i.kind === "day")).toHaveLength(1);
    // 18:00 UTC is 23:30 and 20:00 UTC is 01:30 the next day in Kolkata
    const days = threadItems(list, { timeZone: "Asia/Kolkata" }).filter((i) => i.kind === "day");
    expect(days.map((d) => d.day)).toEqual(["2030-03-05", "2030-03-06"]);
  });

  it("gives message items their own key, and an empty thread no items", () => {
    const m = message();
    expect(threadItems([m]).find((i) => i.kind === "message")?.key).toBe(m.key);
    expect(threadItems([])).toEqual([]);
  });
});

describe("reply snippet", () => {
  const text = (value: string | null): Parameters<typeof replySnippet>[0] => ({ text: value, attachments: [], deleted: false });

  it("is the first line of the text", () => {
    expect(replySnippet(text("hello\nsecond line"))).toBe("hello");
    expect(replySnippet(text("hello\r\nsecond"))).toBe("hello");
    expect(replySnippet(text("\n\n  hello\nworld"))).toBe("hello");
  });

  it("keeps a line of exactly 100 code points and cuts a longer one with an ellipsis", () => {
    expect(replySnippet(text("a".repeat(100)))).toBe("a".repeat(100));
    expect(replySnippet(text("a".repeat(101)))).toBe(`${"a".repeat(100)}…`);
  });

  it("counts code points, not UTF-16 units", () => {
    const line = "😀".repeat(100);
    expect(replySnippet(text(line))).toBe(line);
    expect(replySnippet(text(`${line}😀`))).toBe(`${line}…`);
    expect(replySnippet(text("é".normalize("NFD").repeat(60)))).toBe(`${"é".normalize("NFD").repeat(50)}…`);
  });

  it("cuts the first line only, however long the rest is", () => {
    expect(replySnippet(text(`short\n${"b".repeat(500)}`))).toBe("short");
  });

  it("shows the first file name of a message with no text", () => {
    const files = [{ id: "attachment1" }, { id: "attachment2", filename: "plan.pdf" }, { id: "attachment3", filename: "other.png" }];
    expect(replySnippet({ text: null, attachments: files, deleted: false })).toBe("plan.pdf");
    expect(replySnippet({ text: "   \n ", attachments: files, deleted: false })).toBe("plan.pdf");
  });

  it("prefers the text when a message has both", () => {
    expect(replySnippet({ text: "look", attachments: [{ id: "attachment1", filename: "plan.pdf" }], deleted: false })).toBe("look");
  });

  it("is null when there is nothing to show", () => {
    expect(replySnippet(text(null))).toBeNull();
    expect(replySnippet(text(""))).toBeNull();
    expect(replySnippet({ text: null, attachments: [{ id: "attachment1" }], deleted: false })).toBeNull();
    expect(replySnippet({ text: "gone", attachments: [{ id: "attachment1", filename: "plan.pdf" }], deleted: true })).toBeNull();
  });
});

describe("draft store", () => {
  it("keeps a draft per room", () => {
    const drafts = createDraftStore();
    drafts.set("room1", "hello");
    drafts.set("room2", "other");
    expect(drafts.get("room1")).toBe("hello");
    expect(drafts.get("room2")).toBe("other");
    expect(drafts.get("room3")).toBe("");
  });

  it("clears a draft when it is set empty or cleared", () => {
    const drafts = createDraftStore();
    drafts.set("room1", "hello");
    drafts.set("room1", "");
    expect(drafts.get("room1")).toBe("");
    drafts.set("room1", "again");
    drafts.set("room2", "keep");
    drafts.clear("room1");
    expect(drafts.get("room1")).toBe("");
    expect(drafts.get("room2")).toBe("keep");
    drafts.clearAll();
    expect(drafts.get("room2")).toBe("");
  });

  it("tells listeners about changes only", () => {
    const drafts = createDraftStore();
    const cb = vi.fn();
    const off = drafts.subscribe(cb);
    drafts.set("room1", "a");
    drafts.set("room1", "a");
    drafts.clear("room2");
    drafts.clear("room1");
    drafts.clearAll();
    expect(cb).toHaveBeenCalledTimes(2);
    off();
    drafts.set("room1", "b");
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it("does not share drafts between stores", () => {
    const a = createDraftStore();
    const b = createDraftStore();
    a.set("room1", "mine");
    expect(b.get("room1")).toBe("");
  });
});
