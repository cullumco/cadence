---
name: release
description: Prepare and publish a Cadence release through the verified GitHub Actions workflow. Use when the user says "release", "publish", "cut a version", or "ship it". Explicitly invoking this skill authorizes publication unless the user limits the task to preparation or a dry run.
---

# Release Cadence

Follow `RELEASING.md`. Respect the user's requested scope: preparing a release,
fixing the pipeline or running a dry run does not authorize publication. An
explicit `/release` invocation authorizes the documented release flow unless
the user limits it; do not ask for the same authorization again. Cadence ships
from GitHub only; never publish to npm.

1. Check the latest GitHub Release and the version on the `release` branch. Decide an unpublished
   version; do not assume `main` has already shipped.
2. On a branch, synchronize `package.json`, both root versions in
   `package-lock.json`, `.claude-plugin/plugin.json` and
   `.codex-plugin/plugin.json`. The marketplace keeps pointing at `release`.
3. Write `.github/releases/vX.Y.Z.md` before committing. Run
   `npm run release:alpha -- --dry-run`: build, version/manifest checks, tests,
   pack and temporary consumer smoke test. The local command never publishes.
4. Commit the candidate, open a PR and wait for Linux/macOS `Verify` checks.
   Merge only within the user's authorized scope. Record the full main merge SHA.
5. If publication is authorized, dispatch `Release` on **main** with `target`
   equal to that reviewed current main SHA and `publish=true`. Otherwise use
   `publish=false` or return the prepared PR. Never publish locally or push a tag.

   ```bash
   gh workflow run release.yml --ref main -f target=<full-reviewed-main-sha> -F publish=true
   ```

6. Follow the run. It creates the tag and GitHub Release with the tested
   tarball, then moves the `release` branch. Check the tag's commit and the
   version on `release` before reporting success.
7. If a step fails, use the recovery section in `RELEASING.md`. Re-run the
   failed job in the same run; never replace a release's files, move a
   conflicting tag or push to `release` by hand.

Vercel deploys the website from `main` independently. Its success is not evidence
that the plugin shipped, and shipping does not update users' plugin caches.
