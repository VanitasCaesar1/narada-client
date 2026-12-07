# Demo host

A small Hono server that stands in for an app's own backend, for the demo apps and their tests. **Development only**: it signs anyone in by name, with no password. `src/signin.ts` marks what a real host must replace.

| Route | Does |
|---|---|
| `POST /api/signin { name }` | Signs `name` in. Answers `{ subject, session, token, expiresAt }`. |
| `GET /api/token` with `Authorization: Demo <session>` | A new 5-minute token, `{ token, expiresAt }`. An app's `getToken` calls it. |
| `POST /api/rooms { name?, members }` with the same header | Creates a chat through the admin API and answers `{ roomId }`. `members` are user names; the signed-in user is always a member. Two people and no `name` make a direct chat. |
| `GET /health` | `{ ok: true }` |

`src/jwt.ts` is the reference for a real host: it signs the Narada token with `jose` (HS256; claims `sub`, `iat`, `exp`, and `iss` and `aud` only when the server sets them). `src/admin.ts` is the one admin call it needs.

```sh
NARADA_HS256_SECRET=<the server's secret> NARADA_ADMIN_KEY=<the admin key> pnpm --filter @narada/demo-host start
```

It listens on `127.0.0.1:7360`. `DEMO_HOST_BIND` and `DEMO_HOST_PORT` change that, and an address other than 127.0.0.1 also needs `DEMO_HOST_INSECURE=1`. It refuses to start with `NODE_ENV=production`. The header of `src/index.ts` lists every setting.
