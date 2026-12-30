import test from "node:test";
import assert from "node:assert/strict";
import { validateMetadata, validateTarget, validateReceipt } from "../scripts/release-policy.mjs";
import { publishVerified } from "../scripts/release-publish.mjs";
import { packageTree, pushChannel, readChannel } from "../scripts/release-channel.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const commit = "a".repeat(40);
const expected = { name: "@cullumco/cadence", version: "0.4.0", commit, integrity: "sha512-tested" };
const receipt = { ...expected, dirty: false, filename: "cullumco-cadence-0.4.0.tgz" };
const metadata = () => ({
  pkg: { name: expected.name, version: "0.4.0", repository: { url: "git+https://github.com/cullumco/cadence.git" } },
  lock: { version: "0.4.0", packages: { "": { version: "0.4.0" } } },
  claude: { name: "cadence", version: "0.4.0" }, codex: { name: "cadence", version: "0.4.0" },
  marketplace: { plugins: [{ name: "cadence", source: { source: "github", repo: "cullumco/cadence", ref: "release" } }] }, notes: "Changes for 0.4.0",
});

test("release: all package and plugin versions must match before packing", () => {
  assert.equal(validateMetadata(metadata()).tag, "v0.4.0");
  for (const field of ["claude", "codex", "lock"]) {
    const data = metadata(); data[field].version = "0.3.0";
    assert.throws(() => validateMetadata(data), /does not match/);
  }
  const data = metadata(); data.lock.packages[""].version = "0.3.0";
  assert.throws(() => validateMetadata(data), /root package/);
});

test("release: missing notes, wrong package and any other marketplace source fail", () => {
  const data = metadata(); data.notes = "";
  assert.throws(() => validateMetadata(data), /Missing release notes/);
  data.notes = "notes"; 
  for (const source of [
    { source: "npm", package: expected.name },
    { source: "github", repo: "cullumco/cadence" },
    { source: "github", repo: "cullumco/cadence", ref: "release", sha: commit },
  ]) {
    data.marketplace.plugins[0].source = source;
    assert.throws(() => validateMetadata(data), /Marketplace/);
  }
  data.pkg.name = "another-package";
  assert.throws(() => validateMetadata(data), /package name/);
});

test("release: publish requires exact reviewed SHA, main ancestry and clean tree", () => {
  const state = { head: commit, workflowCommit: commit, onMain: true, dirty: false };
  validateTarget(commit, state);
  assert.throws(() => validateTarget("main", state), /full 40/);
  assert.throws(() => validateTarget(commit, { ...state, head: "b".repeat(40) }), /does not match/);
  assert.throws(() => validateTarget(commit, { ...state, workflowCommit: "b".repeat(40) }), /started this workflow/);
  assert.throws(() => validateTarget(commit, { ...state, onMain: false }), /origin\/main/);
  assert.throws(() => validateTarget(commit, { ...state, dirty: true }), /dirty/);
});

test("release: receipt binds bytes and package identity to the verified commit", () => {
  validateReceipt(receipt, expected, expected.integrity);
  for (const field of ["name", "version", "commit", "filename"]) {
    assert.throws(() => validateReceipt({ ...receipt, [field]: "wrong" }, expected, expected.integrity));
  }
  assert.throws(() => validateReceipt(receipt, expected, "sha512-changed"), /integrity changed/);
  assert.throws(() => validateReceipt({ ...receipt, dirty: true }, expected, expected.integrity), /clean checkout/);
});

function fixture({ released = false, bytes = expected.integrity, tag = released ? commit : null, branch = null, failRelease = false, failPush = false } = {}) {
  const calls = [];
  const state = { released, tag, branch, failRelease, failPush };
  const deps = {
    meta: { name: expected.name, version: expected.version, tag: "v0.4.0", notes: "release notes" }, target: commit, integrity: expected.integrity,
    github: async (path) => {
      if (path.startsWith("git/ref/tags")) return state.tag ? { object: { sha: state.tag } } : null;
      if (path.startsWith("commits/")) return { sha: state.tag };
      assert.ok(path.startsWith("releases/tags"));
      return state.released ? { draft: false, prerelease: false } : null;
    },
    releaseIntegrity: async () => bytes,
    createRelease: async () => {
      calls.push("release");
      if (state.failRelease) throw new Error("GitHub unavailable");
      state.released = true; state.tag = commit;
    },
    channel: async () => state.branch,
    updateChannel: async () => {
      calls.push("branch");
      if (state.failPush) throw new Error("push rejected");
      state.branch = { version: expected.version, matches: true };
    },
  };
  return { calls, deps, state };
}

test("release: the GitHub release exists before the install branch moves", async () => {
  const { calls, deps } = fixture({ branch: { version: "0.3.0", matches: false } });
  assert.equal((await publishVerified(deps)).state, "published");
  assert.deepEqual(calls, ["release", "branch"]);
});

test("release: a missing install branch is created", async () => {
  const { calls, deps } = fixture();
  await publishVerified(deps);
  assert.deepEqual(calls, ["release", "branch"]);
});

test("release: conflicting tag, changed bytes and rollback stop before any write", async () => {
  for (const [options, message] of [
    [{ tag: "b".repeat(40) }, /different commit/],
    [{ released: true, bytes: "sha512-other" }, /different bytes/],
    [{ branch: { version: "0.5.0", matches: false } }, /older version/],
  ]) {
    const { calls, deps } = fixture(options);
    await assert.rejects(publishVerified(deps), message);
    assert.deepEqual(calls, []);
  }
});

test("release: a failed GitHub release never moves the install branch", async () => {
  const { calls, deps } = fixture({ failRelease: true });
  await assert.rejects(publishVerified(deps), /GitHub unavailable/);
  assert.deepEqual(calls, ["release"]);
});

test("release: retry after a failed push reuses the release and finishes", async () => {
  const { calls, deps, state } = fixture({ failPush: true });
  await assert.rejects(publishVerified(deps), /push rejected/);
  state.failPush = false;
  await publishVerified(deps);
  assert.deepEqual(calls, ["release", "branch", "branch"]);
});

test("release: rerunning a finished release changes nothing", async () => {
  const { calls, deps } = fixture({ released: true, branch: { version: "0.4.0", matches: true } });
  assert.equal((await publishVerified(deps)).state, "already-published");
  assert.deepEqual(calls, []);
});

test("release: install branch holds the tarball's files, keeps history and executable bits", async () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-channel-test-"));
  const cwd = process.cwd();
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const pack = (version) => {
    mkdirSync(join(root, "package/bin"), { recursive: true });
    mkdirSync(join(root, "package/dist"), { recursive: true });
    writeFileSync(join(root, "package/package.json"), JSON.stringify({ version }));
    writeFileSync(join(root, "package/dist/hook.js"), version);
    writeFileSync(join(root, "package/bin/cadence"), "#!/usr/bin/env node", { mode: 0o755 });
    execFileSync("tar", ["-czf", join(root, "p.tgz"), "-C", root, "package"]);
    return packageTree(join(root, "p.tgz"));
  };
  try {
    execFileSync("git", ["init", "--quiet", "--bare", join(root, "remote.git")]);
    execFileSync("git", ["init", "--quiet", join(root, "work")]);
    process.chdir(join(root, "work"));
    git("remote", "add", "origin", join(root, "remote.git"));
    writeFileSync(".gitignore", "dist/\n"); // dist is ignored in the source repo; it must still ship

    const first = await pack("0.4.0");
    assert.equal(readChannel(first), null);
    const one = pushChannel(first, "one");
    assert.deepEqual(readChannel(first), { commit: one, version: "0.4.0", matches: true });
    assert.match(git("ls-tree", "-r", one), /100755 blob \w+\tbin\/cadence/);
    assert.deepEqual(git("ls-tree", "-r", "--name-only", one).split("\n"), ["bin/cadence", "dist/hook.js", "package.json", "vercel.json"]);

    const second = await pack("0.4.1");
    assert.equal(readChannel(second).matches, false);
    const two = pushChannel(second, "two");
    assert.equal(git("rev-parse", `${two}^`), one);
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
