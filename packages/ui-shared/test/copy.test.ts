import { describe, expect, it } from "vitest";
import type { Message } from "@narada/core";
import { connectionNotice, copy, replyText } from "../src";

const target = (over: Partial<Message>): Message => ({ text: "hi", deleted: false, attachments: [], ...over }) as Message;

describe("connectionNotice", () => {
  it("says nothing while the connection is fine", () => {
    for (const state of ["starting", "online", "stopped"] as const) expect(connectionNotice({ state })).toBeNull();
  });

  it("names the state, as an alert when the user has to act", () => {
    expect(connectionNotice({ state: "connecting" })).toEqual({ text: "Connecting…", tone: "info" });
    expect(connectionNotice({ state: "offline" })?.tone).toBe("info");
    expect(connectionNotice({ state: "signed_out", reason: "device_revoked" })).toEqual({ text: "This device was signed out.", tone: "alert" });
    expect(connectionNotice({ state: "signed_out" })?.text).toBe("You've been signed out.");
    expect(connectionNotice({ state: "blocked" })?.text).toBe("This app can't open its local data.");
  });
});

describe("replyText", () => {
  it("quotes the message, or says what it was", () => {
    expect(replyText(undefined)).toBe(copy.message.earlier);
    expect(replyText(target({ text: "hello there" }))).toBe("hello there");
    expect(replyText(target({ text: null, deleted: true }))).toBe(copy.message.deleted);
    expect(replyText(target({ text: null }))).toBe(copy.message.attachment);
  });
});

describe("copy", () => {
  it("builds the labels that carry a name or a count", () => {
    expect(copy.unread(false)).toBe(" unread");
    expect(copy.unread(true)).toBe(" unread, muted");
    expect(copy.viewer.position(2, 5)).toBe("2 / 5");
    expect(copy.attachment.open("photo.png")).toBe("Open photo.png");
  });
});
