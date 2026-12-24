# Contributing

Bug reports, fixes and ideas are welcome. For a security problem, follow the
[security policy](SECURITY.md) instead of opening an issue.

## Before you start

For anything larger than a small fix, open an issue first and say what you want to change. That avoids
work on something that is already under way or does not fit.

## Set up

You need Node.js 22.12 or later (24 recommended), pnpm 10 and Docker.
[Develop](README.md#develop) in the README has the commands. No radio is needed: with
`ATALAYA_DEV_RADIOS=true` you can add simulated ones, whose repeaters take the admin password
`password`.

## Make the change

- Keep a pull request to one subject.
- Add a test that fails without your change. Tests wait for what they expect rather than for a fixed
  time.
- Repeater commands belong in the driver package, and every query goes through the access layer in
  `apps/server/src/server/dal`, so that a role sees only what it may.
- After changing `packages/db/src/schema`, run `pnpm db:generate` and commit the migration. A
  migration must keep the previous release working, since both run side by side during an upgrade.
- If people will notice the change, add a line under **Unreleased** in the [changelog](CHANGELOG.md),
  and update the guides in `docs/`.
- If you fix or add something in the edge that its owners should upgrade for, raise `EDGE_REVISION` in
  `packages/protocol/src/constants.ts` and say what older edges lack in `REVISIONS` in
  `apps/server/src/lib/edge-version.ts`. The server then marks older edges as out of date. Leave it
  alone for other changes, and when the protocol version goes up for the same change.
- Write in plain American English, in the interface, the documentation and commit messages.
- Start each commit's subject, and the pull request's title, with a
  [conventional commit](https://www.conventionalcommits.org) type, then say in a few words what it does:
  `fix: keep results until the server has them`. The types are `build`, `chore`, `ci`, `docs`, `feat`,
  `fix`, `perf`, `refactor`, `revert`, `style` and `test`. A scope is optional, as in `fix(edge): …`.
  `main` refuses other messages.

## Check it

```bash
pnpm format         # Prettier
pnpm lint
pnpm typecheck
pnpm test           # starts TimescaleDB and Redis in Docker
pnpm build && pnpm e2e   # the built app in a browser, with a simulated radio
```

The first time, `pnpm --filter @atalaya/server exec playwright install chromium` downloads the
browser. CI runs all of these, builds both images for amd64 and arm64, and fails on known
vulnerabilities that have a fix.

## Releases

Every commit on `main` is published as a version. A release is a `vYY.MM.CC` tag on one of them, with
a changelog section headed with that version. When you make one, also set `ATALAYA_VERSION` in
[`deploy/.env.example`](deploy/.env.example) to it.

## License

Contributions are under the project's [Apache License 2.0](LICENSE). Only submit what you may license
that way.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
