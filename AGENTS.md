# AGENTS.md

pi-herdr-agents is a Pi extension for agent collaboration in Herdr Core, built with TypeScript and Bun.

- Use English for repository work, including documentation, comments, and contributor communication.
- `extensions/index.ts` is the sole entry point. `hc-tools.ts` registers the Pi tools, and `hc-client.ts` runs `hc` commands and resolves terminal relationships.
- `tests/` contains Bun tests. The package-loading test covers the entry point declared in `package.json`.
- Use two-space indentation, single quotes, and semicolons in TypeScript.
- Run `bun run lint` and `bun test` after changing code. Use `bun run format` to format TypeScript.

## Releasing

1. Move the `## Unreleased` entries in `CHANGELOG.md` under `## X.Y.Z`, bump `version` in `package.json`, and commit both as `chore: prepare version X.Y.Z`.
2. After approval, push `main` without tagging. Manually run [Release](.github/workflows/release.yml) on `jwu/pi-herdr-agents` at `main`. The default `mode=check` runs lint, tests and `npm pack --dry-run`.
3. Confirm npm trusts `jwu/pi-herdr-agents` and `release.yml` for `@johnnywu/pi-herdr-agents`. Run `mode=preview` to verify the package, current `main` SHA, numeric `X.Y.Z` version and npm OIDC exchange without publishing.
4. With release approval, run `mode=publish` on the same SHA. The workflow requires an unused tag, an unpublished version above `latest` and nonempty changelog notes. It pushes the annotated `vX.Y.Z` tag, publishes to npm with provenance and creates the GitHub release from those notes. Verify all three before retrying any failed step.
