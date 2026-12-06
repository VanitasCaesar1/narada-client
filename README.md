# Narada client SDK

Client libraries for Narada, a chat server: a platform-neutral core with an offline-first outbox, a local cache and realtime sync, plus adapters for the web, React Native and NitroUI, React hooks and UI kits.

**Status: pre-0.1, under construction.** Nothing is published yet and the API will change. This repository currently holds only the workspace, lint, CI and release setup.

## Planned packages

| Package | What it is |
|---|---|
| `@narada/protocol` | Types generated from the server's pinned OpenAPI contract and error catalog |
| `@narada/core` | The client: sync engine, timelines, outbox. Depends only on phoenix.js and `@narada/protocol` |
| `@narada/web` | Web runtime adapter (IndexedDB through Dexie, leader tab) |
| `@narada/react-native` | React Native adapter (SQLite) |
| `@narada/nitro`, `@narada/nitro-networking` | NitroUI adapter and its networking module |
| `@narada/react` | Provider and hooks |
| `@narada/ui-web`, `@narada/ui-native` | UI kits, built only on the public API |
| `@narada/adapter-tests` | Conformance suites for socket and store adapters |

Private, never published: the scenario suite (the correctness checks), the fault-injecting test proxy, the demo host and demo apps, and the examples.

## Supported servers

Narada server feature levels 4 and 5.

## Design

The design is `docs/designs/sdk-stage1.md` in the Narada server repository. It is the reference for scope, the release plan (0.1.0 web, 0.2.0 React Native, 0.3.0 NitroUI) and the implementation groups.

## Development

Requires Node 24 (see `.nvmrc`) and pnpm 10.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under the [Apache License 2.0](LICENSE).
