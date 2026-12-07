import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@narada/core";
import { NaradaError } from "@narada/core";
import { logRejectedSends } from "../src/log-sends";

afterEach(() => vi.restoreAllMocks());

function clientWhoseSend(send: Client["send"]): Client {
  return { send } as unknown as Client;
}

describe("logRejectedSends", () => {
  it("passes a send through", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const client = clientWhoseSend(send);
    logRejectedSends(client);
    await client.send("room1", "hello", { replyTo: "message4" });
    expect(send).toHaveBeenCalledWith("room1", "hello", { replyTo: "message4" });
  });

  it("logs what a rejected send said, and rejects with the same error", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = Object.assign(new Error("Error preparing Blob/File data to be stored in object store"), { name: "UnknownError" });
    const client = clientWhoseSend(vi.fn().mockRejectedValue(failure));
    logRejectedSends(client);
    await expect(client.send("room1", "hello")).rejects.toBe(failure);
    expect(error).toHaveBeenCalledWith("demo: a send was rejected: UnknownError: Error preparing Blob/File data to be stored in object store");
  });

  it("names the code of an SDK error", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new NaradaError({ code: "limit_exceeded", action: "give_up", message: "Too big." });
    const client = clientWhoseSend(vi.fn().mockRejectedValue(failure));
    logRejectedSends(client);
    await expect(client.send("room1", "hello")).rejects.toBe(failure);
    expect(error.mock.calls[0]?.[0]).toContain("(limit_exceeded)");
  });
});
