# Contributing

Thank you for helping. The project is pre-0.1 and its scope is set by the stage 1 design in the Narada server repository (`docs/designs/sdk-stage1.md`); read it before a larger change.

## Setup

Node 24 (`.nvmrc`) and pnpm 10 (pinned in `package.json`; Corepack picks it up).

```sh
pnpm install
```

## Checks

Every pull request must pass, and CI runs the same commands:

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm size       # bundle budgets, once packages exist
pnpm hygiene    # no local paths, personal emails or public IP addresses
```

`pnpm denylist` checks for terms kept in a CI secret. It passes locally with an empty list, and CI skips it on pull requests from forks.

## Pull requests

- One pull request does one thing. Keep it small enough to review in one sitting.
- Every commit builds and passes the checks. The subject says what changed (72 characters at most); the body says why.
- A change to a published `@narada/*` package needs a changeset: run `pnpm changeset` and commit the file. All published packages share one version. Before 1.0 a minor bump can break; a patch cannot.
- `@narada/core` and `@narada/react` cannot import `react-native`, `react-dom` or an adapter. The UI kits and demo apps import only package entry points. ESLint enforces both.
- Write TypeScript in strict mode, ESM only. Root scripts are TypeScript run with plain `node`, so they use erasable syntax only (no enums or parameter properties).

## Reporting problems

For a bug, say what happened, what you expected, how to reproduce it, and the versions. Report a security problem privately: see [SECURITY.md](SECURITY.md).

By contributing you agree that your work is licensed under the Apache License 2.0, and you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
