import { describe, expect, it } from "vitest";
import { HostError, REFRESH_MARGIN_MS, createChat, signIn, tokenSource } from "../src/host-api";

function reply(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

function fakeFetch(...answers: (Response | Error)[]): { fetch: typeof fetch; calls: { path: string; init: RequestInit }[] } {
  const calls: { path: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (input, init) => {
      calls.push({ path: String(input), init: init ?? {} });
      const next = answers.shift();
      if (next === undefined) throw new Error("no answer left");
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  };
}

describe("signIn", () => {
  it("posts the name and returns what the host answers", async () => {
    const answer = { subject: "demo-ada", session: "session1", token: "token1", expiresAt: "2030-01-01T00:05:00.000Z" };
    const { fetch, calls } = fakeFetch(reply(200, answer));
    expect(await signIn("Ada", fetch)).toEqual(answer);
    expect(calls[0]?.path).toBe("/api/signin");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ name: "Ada" });
  });

  it("throws the host's own message for a refused name", async () => {
    const { fetch } = fakeFetch(reply(400, { error: "name must be 1 to 40 characters" }));
    await expect(signIn("", fetch)).rejects.toMatchObject({ name: "HostError", status: 400, message: "name must be 1 to 40 characters" });
  });

  it("says the host is not running when it does not answer", async () => {
    const { fetch } = fakeFetch(new TypeError("fetch failed"));
    await expect(signIn("Ada", fetch)).rejects.toMatchObject({ status: 0, message: "The demo host did not answer. Is it running?" });
  });

  it("falls back to the status when the answer has no message", async () => {
    const { fetch } = fakeFetch(reply(502, "bad gateway"));
    await expect(signIn("Ada", fetch)).rejects.toMatchObject({ status: 502, message: "The demo host answered 502." });
  });
});

describe("createChat", () => {
  it("sends the session and the chat, and returns the room id", async () => {
    const { fetch, calls } = fakeFetch(reply(200, { roomId: "room1" }));
    expect(await createChat("session1", { name: "Team", members: ["Bo", "Cy"] }, fetch)).toBe("room1");
    expect(calls[0]?.path).toBe("/api/rooms");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe("Demo session1");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ name: "Team", members: ["Bo", "Cy"] });
  });

  it("throws the host's message when the chat is refused", async () => {
    const { fetch } = fakeFetch(reply(400, { error: "name at least one other user" }));
    await expect(createChat("session1", { members: [] }, fetch)).rejects.toBeInstanceOf(HostError);
  });
});

describe("tokenSource", () => {
  const NOW = Date.UTC(2030, 0, 1);
  const minutes = (n: number): string => new Date(NOW + n * 60_000).toISOString();

  it("uses the sign-in token until it is about to expire", async () => {
    const { fetch, calls } = fakeFetch();
    let now = NOW;
    const getToken = tokenSource("session1", { token: "token1", expiresAt: minutes(5) }, fetch, () => now);
    expect(await getToken({ forceRefresh: false })).toBe("token1");
    now = NOW + 5 * 60_000 - REFRESH_MARGIN_MS - 1;
    expect(await getToken({ forceRefresh: false })).toBe("token1");
    expect(calls).toEqual([]);
  });

  it("asks the host for a new token once the margin is reached, and keeps it", async () => {
    const { fetch, calls } = fakeFetch(reply(200, { token: "token2", expiresAt: minutes(10) }));
    let now = NOW + 5 * 60_000 - REFRESH_MARGIN_MS;
    const getToken = tokenSource("session1", { token: "token1", expiresAt: minutes(5) }, fetch, () => now);
    expect(await getToken({ forceRefresh: false })).toBe("token2");
    expect(calls[0]?.path).toBe("/api/token");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBe("Demo session1");
    now += 60_000;
    expect(await getToken({ forceRefresh: false })).toBe("token2");
    expect(calls).toHaveLength(1);
  });

  it("asks without a first token, and always when told to refresh", async () => {
    const { fetch, calls } = fakeFetch(reply(200, { token: "token1", expiresAt: minutes(5) }), reply(200, { token: "token2", expiresAt: minutes(5) }));
    const getToken = tokenSource("session1", undefined, fetch, () => NOW);
    expect(await getToken({ forceRefresh: false })).toBe("token1");
    expect(await getToken({ forceRefresh: true })).toBe("token2");
    expect(calls).toHaveLength(2);
  });

  it("shares one request between calls that overlap, and asks again after a failure", async () => {
    const { fetch, calls } = fakeFetch(reply(401, { error: "sign in first" }), reply(200, { token: "token2", expiresAt: minutes(5) }));
    const getToken = tokenSource("session1", undefined, fetch, () => NOW);
    const both = await Promise.allSettled([getToken({ forceRefresh: false }), getToken({ forceRefresh: true })]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(calls).toHaveLength(1);
    expect(await getToken({ forceRefresh: false })).toBe("token2");
  });
});
