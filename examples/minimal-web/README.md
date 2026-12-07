# Minimal web example: chat in 30 lines

An inbox and one room from the web kit, in `src/main.tsx`: **28 lines of app code**, counted as the design's Goal 8 says (non-blank, non-comment lines of the app's files under `src/`, imports included, not counting the host's token endpoint). CI runs `node scripts/count-app-lines.ts` and fails above 30.

What it leaves out on purpose: sign-in (a real host signs its users in and serves the token), navigation beyond one Back button, attachments (pass `pickAttachments` to `RoomScreen` to turn them on), and any styling of its own. `index.html` gives the kit's root a parent with a height: the kit fills its parent and does not size itself.

## Run it

Against the test stack (the server with `tools/server/compose.override.yaml`, the test proxy on port 4100, the token server on port 7357, and `node tools/server/seed.ts` for users and rooms; the `integration` job in `.github/workflows/ci.yml` has the commands):

```sh
pnpm --filter @narada/example-minimal-web dev
```

Then open `http://localhost:5173/?user=<subject>`, with a subject from `tools/server/.seed.json` (`users.alice`, for example).

The example reaches the token server at `http://localhost:7357/token?subject=<user>`, which mints a token for any subject without a password. A real host answers that request from its own session, after signing the user in: see `apps/demo-host` for what it signs.
