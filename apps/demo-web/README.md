# Web demo

A Vite + React app on `@narada/web` and `@narada/ui-web`: sign in by name, an inbox, direct chats and groups, text and images, edit and delete, reactions, typing, presence and an inspector panel built on `client.inspect()`. It signs in through the demo host (`apps/demo-host`).

The demo wraps the kit's `RoomScreen` in its own header (a back control and who is online), and replaces the kit's `MessageActions` slot with one that also edits and deletes the user's own messages. The kit is imported by its entry points only (`@narada/ui-web/styles.css` is the one subpath).

## Run it

You need the Narada server with the override in `tools/server/compose.override.yaml` (the `demo-e2e` job in `.github/workflows/ci.yml` has the exact commands), the test proxy (`pnpm --filter @narada/test-proxy start`, port 4100), and the bucket's CORS rule for image uploads (`SEED_COLD_ROOMS=0 node tools/server/seed.ts`). Then:

```sh
NARADA_HS256_SECRET=<the server's secret> NARADA_ADMIN_KEY=<the admin key> pnpm --filter @narada/demo-host start
pnpm --filter @narada/demo-web dev        # http://localhost:5173
```

The dev server and `vite preview` forward `/api` to the demo host (`DEMO_HOST_URL`, default `http://127.0.0.1:7360`), so the host needs no CORS settings. The app talks to the Narada server at `VITE_NARADA_URL` (default `http://localhost:4100`, the proxy in front of the test server). `?log=info` or `?log=debug` on the page's address turns the client's logging up.

## End-to-end flows

`e2e/*.spec.ts` are the web flows of the design's Goal 9: two users in two browser contexts sign in, start a direct chat and a group, send text and an image, edit, delete, react, see typing and presence, and go offline and back. They run in CI (the `demo-e2e` job, one job per browser), against the server at the pinned commit:

```sh
pnpm --filter @narada/demo-web exec playwright test --project=chromium
```

Playwright starts the demo host and serves the built app on port 4173. Each person's browser console is printed with a `[<label>]` prefix, and a failed test keeps a screenshot and a trace for each person.
