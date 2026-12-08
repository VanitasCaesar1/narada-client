# @narada/ui-web

## 0.1.0

### Minor Changes

- a4d7752: First release (0.1.0): the web part of the Narada client SDK.
  
  - `@narada/protocol`: types generated from the server's pinned OpenAPI contract and error catalog.
  - `@narada/core`: the client, with a local cache, an offline-first outbox and realtime sync.
  - `@narada/web`: the web runtime adapter (IndexedDB, a leader tab, kept files and uploads).
  - `@narada/react`: the provider and hooks.
  - `@narada/ui-web`: the web UI kit (inbox, room screen, composer, media viewer).
  - `@narada/adapter-tests`: the conformance suites for socket and store adapters.

### Patch Changes

- Updated dependencies [a4d7752]
  - @narada/core@0.1.0
  - @narada/react@0.1.0
