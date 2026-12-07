// The demo host: a small Hono server that stands in for an app's own backend. It signs a demo user in
// by name, signs the Narada token itself (jwt.ts) and creates direct chats and groups through the
// admin API (admin.ts). It is for development only (see signin.ts): it listens on 127.0.0.1 unless
// DEMO_HOST_INSECURE=1 and refuses to start with NODE_ENV=production.
//
//   NARADA_HS256_SECRET=<secret> NARADA_ADMIN_KEY=<key> node apps/demo-host/src/index.ts
//
// Settings (environment):
//   NARADA_HS256_SECRET   the secret the server verifies tokens with (required, at least 32 bytes)
//   NARADA_ADMIN_KEY      the admin API key (required)
//   NARADA_URL            the server, default http://localhost:4000 (the admin API is not sent through the test proxy)
//   NARADA_HS256_ISSUER   the issuer to put in tokens, only when the server sets one
//   NARADA_JWT_AUDIENCES  the server's audiences, comma separated; the first one goes in tokens
//   DEMO_HOST_PORT        default 7360
//   DEMO_HOST_BIND        the address to listen on, default 127.0.0.1 (another address needs DEMO_HOST_INSECURE=1)
//   DEMO_HOST_INSECURE    1 to allow listening beyond this machine

import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Context } from "hono";
import { AdminError, DEFAULT_SERVER_URL, createAdmin } from "./admin.ts";
import type { Admin, RoomMember } from "./admin.ts";
import { MIN_SECRET_BYTES, signToken } from "./jwt.ts";
import type { JwtSettings } from "./jwt.ts";
import { Sessions } from "./signin.ts";
import type { DemoUser } from "./signin.ts";

export const DEFAULT_PORT = 7360;
export const DEFAULT_BIND = "127.0.0.1";

/** The most members a chat made here can have, the caller included. */
export const MAX_MEMBERS = 50;

export interface AppDeps {
  jwt: JwtSettings;
  admin: Admin;
  sessions?: Sessions;
  /** The clock, milliseconds since the epoch (a test passes its own). */
  now?: () => number;
}

/** The routes. Built without a listener, so a test can call `app.request(...)`. */
export function createApp(deps: AppDeps): Hono {
  const sessions = deps.sessions ?? new Sessions();
  const now = deps.now ?? Date.now;
  const app = new Hono();

  const bad = (c: Context, message: string): Response => c.json({ error: message }, 400);
  const unauthorized = (c: Context): Response => c.json({ error: "sign in first: send Authorization: Demo <session>" }, 401);
  const readJson = async (c: Context): Promise<Record<string, unknown> | undefined> => {
    try {
      const body: unknown = await c.req.json();
      return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };

  app.get("/health", (c) => c.json({ ok: true }));

  // Sign in by name: no password (demo only, see signin.ts). Answers with a first token too, so an app
  // can start its client at once; the token endpoint below is what `getToken` calls from then on.
  app.post("/api/signin", async (c) => {
    const body = await readJson(c);
    if (body === undefined || typeof body["name"] !== "string") return bad(c, "send { name } as JSON");
    const signedIn = sessions.signIn(body["name"]);
    if (signedIn === undefined) return bad(c, "name must be 1 to 40 characters and have a letter or digit from A to Z");
    const { token, expiresAt } = await signToken(deps.jwt, signedIn.user.subject, now());
    return c.json({ subject: signedIn.user.subject, session: signedIn.session, token, expiresAt });
  });

  // A new 5-minute token for the signed-in user. The SDK calls this whenever it needs a token, so a
  // short lifetime also exercises the refresh path.
  app.get("/api/token", async (c) => {
    const user = sessions.authenticate(c.req.header("authorization"));
    if (user === undefined) return unauthorized(c);
    return c.json(await signToken(deps.jwt, user.subject, now()));
  });

  // Creates a chat through the admin API: the signed-in user plus the named users. Two people and no
  // chat name make a direct chat (the same one every time); anything else is a group the caller administers.
  app.post("/api/rooms", async (c) => {
    const caller = sessions.authenticate(c.req.header("authorization"));
    if (caller === undefined) return unauthorized(c);
    const body = await readJson(c);
    if (body === undefined) return bad(c, "send { name, members } as JSON");
    const rawName = body["name"];
    if (rawName !== undefined && rawName !== null && typeof rawName !== "string") return bad(c, "name must be a string");
    const name = typeof rawName === "string" && rawName.trim() !== "" ? rawName.trim() : undefined;
    if (name !== undefined && name.length > 100) return bad(c, "name is at most 100 characters");
    const names = body["members"];
    if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) return bad(c, "members must be a list of user names");

    const others = new Map<string, DemoUser>();
    for (const typed of names as string[]) {
      const user = sessions.resolve(typed);
      if (user === undefined) return bad(c, `"${typed}" is not a valid user name`);
      if (user.subject !== caller.subject) others.set(user.subject, user);
    }
    if (others.size === 0) return bad(c, "name at least one other user");
    if (others.size + 1 > MAX_MEMBERS) return bad(c, `a chat has at most ${MAX_MEMBERS} members`);

    const direct = others.size === 1 && name === undefined;
    const members: RoomMember[] = [
      { subject: caller.subject, role: direct ? "member" : "admin", display_name: caller.name },
      ...[...others.values()].map((u): RoomMember => ({ subject: u.subject, role: "member", display_name: u.name })),
    ];
    // A direct chat has one key per pair, so asking for it again returns the room that exists.
    const key = direct ? `dm:${[caller.subject, ...others.keys()].sort().join(":")}` : `group:${randomUUID()}`;
    try {
      const roomId = await deps.admin.upsertRoom(key, { kind: direct ? "direct" : "group", ...(name === undefined ? {} : { name }), members });
      return c.json({ roomId });
    } catch (error) {
      // Say what failed, never the key.
      console.error(`demo-host: creating a room failed: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: "the Narada server did not accept the room", status: error instanceof AdminError ? error.status : 500 }, 502);
    }
  });

  return app;
}

export interface Settings {
  jwt: JwtSettings;
  serverUrl: string;
  adminKey: string;
  port: number;
  bind: string;
}

/** Reads the settings from the environment and refuses what a development-only host must not do. Throws an Error that says what is wrong. */
export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  if (env["NODE_ENV"] === "production") throw new Error("the demo host is for development only and refuses to start with NODE_ENV=production");
  const secret = env["NARADA_HS256_SECRET"];
  if (secret === undefined || secret === "") throw new Error("NARADA_HS256_SECRET is not set");
  if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) throw new Error(`NARADA_HS256_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
  const adminKey = env["NARADA_ADMIN_KEY"];
  if (adminKey === undefined || adminKey === "") throw new Error("NARADA_ADMIN_KEY is not set");
  const bind = env["DEMO_HOST_BIND"] ?? DEFAULT_BIND;
  if (bind !== DEFAULT_BIND && env["DEMO_HOST_INSECURE"] !== "1") {
    throw new Error(`listening on ${bind} lets anyone who can reach it sign in as any user: set DEMO_HOST_INSECURE=1 to allow it`);
  }
  const port = Number(env["DEMO_HOST_PORT"] ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`DEMO_HOST_PORT must be a port number, got ${env["DEMO_HOST_PORT"]}`);
  const issuer = env["NARADA_HS256_ISSUER"];
  const audience = env["NARADA_JWT_AUDIENCES"]?.split(",")[0]?.trim();
  return {
    jwt: {
      secret,
      ...(issuer === undefined || issuer === "" ? {} : { issuer }),
      ...(audience === undefined || audience === "" ? {} : { audience }),
    },
    serverUrl: env["NARADA_URL"] ?? DEFAULT_SERVER_URL,
    adminKey,
    port,
    bind,
  };
}

if (import.meta.main) {
  let settings: Settings;
  try {
    settings = settingsFromEnv();
  } catch (error) {
    console.error(`demo-host: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const app = createApp({ jwt: settings.jwt, admin: createAdmin({ url: settings.serverUrl, key: settings.adminKey }) });
  const server = serve({ fetch: app.fetch, port: settings.port, hostname: settings.bind }, (info) => {
    console.log(`demo-host: http://${info.address}:${info.port} (development only; signs anyone in by name)`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      // Only the HTTP/1 server has it; the one made here is that.
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  }
}
