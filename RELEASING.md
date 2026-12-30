# Releasing Cadence

Cadence ships from GitHub. Nothing is published to npm; the old
`@cullumco/cadence` npm package stopped at 0.3.0, and `"private": true` in
`package.json` prevents an accidental publish.

| Surface | Source of truth | What changes it |
| --- | --- | --- |
| Source and website | A commit on `main` | Merge a reviewed PR |
| Installable plugin | The `release` branch (built files only) | `Release` workflow with `publish=true` |
| CLI and MCP server | `cadence.tgz` on the latest GitHub Release | The same workflow run |
| Installed client | Its local plugin cache | The client's normal plugin update/reload |

`dist/` is not committed on `main`, so the marketplace cannot install from it.
The workflow commits the tested package files to `release` instead. Never edit
that branch by hand, and don't delete it: new installs would fail.

## Prepare a candidate

1. On a branch, set a new stable `X.Y.Z` in `package.json`, both root version
   fields in `package-lock.json`, `.claude-plugin/plugin.json` and
   `.codex-plugin/plugin.json`.
   `npm version X.Y.Z --no-git-tag-version --ignore-scripts` covers the first
   two. Claude Code decides whether to update from the plugin version, so every
   release needs a new one.
2. Add `.github/releases/vX.Y.Z.md`. It becomes the GitHub Release text.
3. With Node 20+ and the Claude Code CLI:

   ```bash
   npm ci --ignore-scripts
   npm run release:alpha -- --dry-run
   ```

   This checks versions and manifests, builds, tests, packs once, and installs
   that tarball into a temporary consumer. It never publishes.
4. Open a PR, wait for `Verify` on Linux and macOS, then merge after review.
   Record the full 40-character merge SHA.

## Publish

Dispatch `Release` on `main` with the exact current main SHA. The default,
`publish=false`, only verifies. To ship:

```bash
gh workflow run release.yml --ref main -f target=<full-main-sha> -F publish=true
```

Dispatching with `publish=true` is the approval; there is no second prompt. The
run verifies on both systems again, then:

1. Checks the checkout and tarball against the requested commit.
2. Stops on a conflicting tag, different bytes for the same version, or a move
   back to an older version.
3. Creates the tag and GitHub Release with the tested tarball, a copy named
   `cadence.tgz` (so `releases/latest/download/cadence.tgz` always works) and
   `release.json` (commit and SHA-512).
4. Fast-forwards `release` to the same files. This is the step that ships.

## Verify and recover

```bash
gh release view vX.Y.Z --repo cullumco/cadence
gh api repos/cullumco/cadence/commits/vX.Y.Z --jq .sha
gh api 'repos/cullumco/cadence/contents/package.json?ref=release' --jq '.content' | base64 -d | grep '"version"'
```

If a step fails, **re-run the failed job in the same run**. It reuses the tested
tarball (kept for seven days), skips whatever already finished and completes the
rest. If macOS runners are short, GitHub may cancel that job before it starts;
re-running it is safe. For a bad release, ship a new version.
