import { jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { AdminError } from "../src/admin.ts";
import type { Admin, UpsertRoom } from "../src/admin.ts";
import { createApp } from "../src/index.ts";
import type { AppDeps } from "../src/index.ts";
import { TOKEN_TTL_SECONDS } from "../src/jwt.ts";

const SECRET = "demo-secret-for-tests-demo-secret-for-tests";
const NOW = Date.UTC(2030, 0, 2, 3, 4, 5);

interface Upsert {
  key: string;
  room: UpsertRoom;
}

/** An admin that records its calls and answers with a room id built from the key. */
function recordingAdmin(fail?: Error): { admin: Admin; calls: Upsert[] } {
  const calls: Upsert[] = [];
  return {
    calls,
    admin: {
      upsertRoom: (key, room) => {
        calls.push({ key, room });
        return fail === undefined ? Promise.resolve(`room-of-${key}`) : Promise.reject(fail);
      },
    },
  };
}

function setup(overrides: Partial<AppDeps> = {}): { request: (path: string, init?: RequestInit) => Promise<Response>; calls: Upsert[] } {
  const { admin, calls } = recordingAdmin();
  const app = createApp({ jwt: { secret: SECRET }, admin, now: () => NOW, ...overrides });
  return { request: (path, init) => Promise.resolve(app.request(path, init)), calls };
}

function post(body: unknown, session?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(session === undefined ? {} : { authorization: `Demo ${session}` }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

async function signIn(request: ReturnType<typeof setup>["request"], name: string): Promise<{ subject: string; session: string; token: string; expiresAt: string }> {
  const response = await request("/api/signin", post({ name }));
  expect(response.status).toBe(200);
  return (await response.json()) as { subject: string; session: string; token: string; expiresAt: string };
}

describe("GET /health", () => {
  it("answers ok", async () => {
    const { request } = setup();
    expect(await (await request("/health")).json()).toEqual({ ok: true });
  });
});

describe("POST /api/signin", () => {
  it("signs a name in and answers with the subject, a session and a first token", async () => {
    const { request } = setup();
    const result = await signIn(request, "  Ada  ");
    expect(result.subject).toBe("demo-ada");
    expect(result.session.length).toBeGreaterThan(20);
    expect(result.expiresAt).toBe(new Date(NOW + TOKEN_TTL_SECONDS * 1000).toISOString());
    const { payload, protectedHeader } = await jwtVerify(result.token, new TextEncoder().encode(SECRET), { currentDate: new Date(NOW) });
    expect(protectedHeader.alg).toBe("HS256");
    expect(payload.sub).toBe("demo-ada");
  });

  it("makes one user of one name in any case, with a session each time", async () => {
    const { request } = setup();
    const first = await signIn(request, "Ada");
    const second = await signIn(request, "ada");
    expect(second.subject).toBe(first.subject);
    expect(second.session).not.toBe(first.session);
  });

  it.each([
    ["an empty name", { name: "" }],
    ["a blank name", { name: "   " }],
    ["a name with no letter or digit", { name: "!!!" }],
    ["a name over 40 characters", { name: "x".repeat(41) }],
    ["a name that is not a string", { name: 7 }],
    ["no name", {}],
    ["a body that is not an object", [1]],
  ])("answers 400 for %s", async (_label, body) => {
    const { request } = setup();
    expect((await request("/api/signin", post(body))).status).toBe(400);
  });

  it("answers 400 for a body that is not JSON", async () => {
    const { request } = setup();
    expect((await request("/api/signin", post("not json"))).status).toBe(400);
  });
});

describe("tokens", () => {
  it("signs sub, iat and exp with HS256, and nothing else, when the server sets no issuer or audience", async () => {
    const { request } = setup();
    const { token } = await signIn(request, "Ada");
    const { payload } = await jwtVerify(token, new TextEncoder().encode(SECRET), { currentDate: new Date(NOW) });
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "sub"]);
    expect(payload.iat).toBe(Math.floor(NOW / 1000));
    expect(payload.exp).toBe(Math.floor(NOW / 1000) + 300);
  });

  it("adds iss and aud when the server sets them", async () => {
    const { request } = setup({ jwt: { secret: SECRET, issuer: "issuer1", audience: "audience1" } });
    const { token } = await signIn(request, "Ada");
    const { payload } = await jwtVerify(token, new TextEncoder().encode(SECRET), { currentDate: new Date(NOW), issuer: "issuer1", audience: "audience1" });
    expect(payload.iss).toBe("issuer1");
    expect(payload.aud).toBe("audience1");
  });

  it("is rejected by a verifier that has another secret", async () => {
    const { request } = setup();
    const { token } = await signIn(request, "Ada");
    await expect(jwtVerify(token, new TextEncoder().encode("another-secret-another-secret-another"), { currentDate: new Date(NOW) })).rejects.toThrow();
  });
});

describe("GET /api/token", () => {
  it("gives the signed-in user a new 5-minute token", async () => {
    let now = NOW;
    const { request } = setup({ now: () => now });
    const { session } = await signIn(request, "Ada");
    now += 60_000;
    const response = await request("/api/token", { headers: { authorization: `Demo ${session}` } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { token: string; expiresAt: string };
    expect(body.expiresAt).toBe(new Date(now + 300_000).toISOString());
    const { payload } = await jwtVerify(body.token, new TextEncoder().encode(SECRET), { currentDate: new Date(now) });
    expect(payload.sub).toBe("demo-ada");
    expect(payload.exp).toBe(Math.floor(now / 1000) + 300);
  });

  it.each([
    ["no Authorization header", undefined],
    ["another scheme", "Bearer abc"],
    ["an unknown session", "Demo not-a-session"],
    ["an empty session", "Demo "],
  ])("answers 401 for %s", async (_label, header) => {
    const { request } = setup();
    await signIn(request, "Ada");
    const response = await request("/api/token", { headers: header === undefined ? {} : { authorization: header } });
    expect(response.status).toBe(401);
  });

  it("does not know a session of another host process", async () => {
    const { request } = setup();
    const { session } = await signIn(request, "Ada");
    const restarted = setup();
    expect((await restarted.request("/api/token", { headers: { authorization: `Demo ${session}` } })).status).toBe(401);
  });
});

describe("POST /api/rooms", () => {
  it("answers 401 without a session", async () => {
    const { request, calls } = setup();
    expect((await request("/api/rooms", post({ members: ["Bo"] }))).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("makes a direct chat of the caller and one named user, with a key that is the same every time", async () => {
    const { request, calls } = setup();
    const { session } = await signIn(request, "Ada");
    await signIn(request, "Bo");
    const first = await request("/api/rooms", post({ members: ["bo"] }, session));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ roomId: "room-of-dm:demo-ada:demo-bo" });
    expect(calls[0]).toEqual({
      key: "dm:demo-ada:demo-bo",
      room: {
        kind: "direct",
        members: [
          { subject: "demo-ada", role: "member", display_name: "Ada" },
          // The spelling Bo signed in with, not the one typed.
          { subject: "demo-bo", role: "member", display_name: "Bo" },
        ],
      },
    });
    // From Bo's side the key is the same.
    const bo = await signIn(request, "Bo");
    await request("/api/rooms", post({ members: ["Ada"] }, bo.session));
    expect(calls[1]?.key).toBe("dm:demo-ada:demo-bo");
  });

  it("makes a direct chat with a user who has not signed in yet, under the name that was typed", async () => {
    const { request, calls } = setup();
    const { session } = await signIn(request, "Ada");
    expect((await request("/api/rooms", post({ members: ["Cy"] }, session))).status).toBe(200);
    expect(calls[0]?.room.members[1]).toEqual({ subject: "demo-cy", role: "member", display_name: "Cy" });
  });

  it("makes a group of the caller, who administers it, and the named users", async () => {
    const { request, calls } = setup();
    const { session } = await signIn(request, "Ada");
    const response = await request("/api/rooms", post({ name: "  Team  ", members: ["Bo", "Cy", "Bo", "Ada"] }, session));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { roomId: string }).roomId).toMatch(/^room-of-group:[0-9a-f-]{36}$/);
    const call = calls[0];
    expect(call?.room).toEqual({
      kind: "group",
      name: "Team",
      members: [
        { subject: "demo-ada", role: "admin", display_name: "Ada" },
        { subject: "demo-bo", role: "member", display_name: "Bo" },
        { subject: "demo-cy", role: "member", display_name: "Cy" },
      ],
    });
    // Every group is a new room.
    await request("/api/rooms", post({ name: "Team", members: ["Bo", "Cy"] }, session));
    expect(calls[1]?.key).not.toBe(call?.key);
  });

  it("makes a group of three people without a name", async () => {
    const { request, calls } = setup();
    const { session } = await signIn(request, "Ada");
    await request("/api/rooms", post({ members: ["Bo", "Cy"] }, session));
    expect(calls[0]?.room.kind).toBe("group");
    expect(calls[0]?.room.name).toBeUndefined();
  });

  it("makes a named chat of two people a group", async () => {
    const { request, calls } = setup();
    const { session } = await signIn(request, "Ada");
    await request("/api/rooms", post({ name: "Plans", members: ["Bo"] }, session));
    expect(calls[0]?.room.kind).toBe("group");
  });

  it.each([
    ["no members", { members: [] }],
    ["only the caller", { members: ["Ada"] }],
    ["members that are not a list", { members: "Bo" }],
    ["a member that is not a string", { members: [7] }],
    ["a member that is not a valid name", { members: ["!!!"] }],
    ["a name that is not a string", { name: 3, members: ["Bo"] }],
    ["a name over 100 characters", { name: "x".repeat(101), members: ["Bo"] }],
    ["more members than a chat can have", { members: Array.from({ length: 50 }, (_, i) => `user${i + 1}`) }],
  ])("answers 400 for %s", async (_label, body) => {
    const { request, calls } = setup();
    const { session } = await signIn(request, "Ada");
    expect((await request("/api/rooms", post(body, session))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("answers 502, without the admin key, when the server refuses the room", async () => {
    const { admin } = recordingAdmin(new AdminError("PUT /admin/v1/rooms/by-key/dm answered 409 kind_mismatch", 409, "kind_mismatch"));
    const { request } = setup({ admin });
    const { session } = await signIn(request, "Ada");
    const response = await request("/api/rooms", post({ members: ["Bo"] }, session));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "the Narada server did not accept the room", status: 409 });
  });
});
