import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { normalizeServerUrl, storageKey } from "../src/storage-key";

describe("normalizeServerUrl", () => {
  it.each([
    ["https://chat.example.com", "https://chat.example.com"],
    ["https://chat.example.com/", "https://chat.example.com"],
    ["https://chat.example.com///", "https://chat.example.com"],
    ["HTTPS://Chat.Example.COM", "https://chat.example.com"],
    ["https://chat.example.com:443", "https://chat.example.com"],
    ["https://chat.example.com:443/", "https://chat.example.com"],
    ["http://chat.example.com:80", "http://chat.example.com"],
    ["http://chat.example.com:443", "http://chat.example.com:443"],
    ["https://chat.example.com:80", "https://chat.example.com:80"],
    ["https://chat.example.com:8443/", "https://chat.example.com:8443"],
    ["https://chat.example.com:", "https://chat.example.com"],
    ["http://LOCALHOST:4000/", "http://localhost:4000"],
    ["http://[::1]:4000/", "http://[::1]:4000"],
    ["http://[::1]/", "http://[::1]"],
    ["https://chat.example.com/Prefix/", "https://chat.example.com/Prefix"],
    ["  https://chat.example.com/  ", "https://chat.example.com"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeServerUrl(input)).toBe(expected);
  });

  it.each([
    "chat.example.com",
    "ftp://chat.example.com",
    "wss://chat.example.com",
    "https://",
    "https://user:secret@example.com",
    "https://chat.example.com?x=1",
    "https://chat.example.com/#top",
    "https://chat.example.com:99999",
    "https://chat.example.com:0",
    "https://chat.example.com:abc",
  ])("rejects %s", (input) => {
    expect(() => normalizeServerUrl(input)).toThrow(TypeError);
  });
});

describe("storageKey", () => {
  const expected = (url: string, user: string): string =>
    `narada1-${createHash("sha256").update(`${url}\n${user}`).digest("hex").slice(0, 32)}`;

  it("is narada1- plus 32 hex characters of the SHA-256 of the normalized URL, a newline and the user", () => {
    expect(storageKey("https://chat.example.com", "alice")).toBe(expected("https://chat.example.com", "alice"));
    expect(storageKey("https://chat.example.com", "alice")).toMatch(/^narada1-[0-9a-f]{32}$/);
  });

  it("is the same for URLs that normalize alike", () => {
    const key = storageKey("https://chat.example.com", "alice");
    for (const url of ["https://chat.example.com/", "HTTPS://CHAT.EXAMPLE.COM:443/", "https://Chat.Example.com//"]) {
      expect(storageKey(url, "alice")).toBe(key);
    }
  });

  it("differs by user and by server", () => {
    const base = storageKey("https://chat.example.com", "alice");
    expect(storageKey("https://chat.example.com", "bob")).not.toBe(base);
    expect(storageKey("https://chat.example.org", "alice")).not.toBe(base);
    expect(storageKey("http://chat.example.com", "alice")).not.toBe(base);
  });

  it("hashes a user with characters outside ASCII as UTF-8", () => {
    expect(storageKey("https://chat.example.com", "zoë/日本")).toBe(expected("https://chat.example.com", "zoë/日本"));
  });
});
