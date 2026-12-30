import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CHANNEL } from "./release-policy.mjs";

function git(args, env = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr}`);
  return result.stdout.trim();
}

// Git tree holding exactly the tested tarball's files. The one addition stops
// Vercel from trying to build a site preview out of a branch that has no site.
export async function packageTree(tarball) {
  const scratch = await mkdtemp(join(tmpdir(), "cadence-channel-"));
  try {
    const files = join(scratch, "files");
    await mkdir(files);
    const tar = spawnSync("tar", ["-xzf", tarball, "-C", files, "--strip-components=1"], { encoding: "utf8" });
    if (tar.status !== 0) throw new Error(`Could not unpack the tested tarball: ${tar.stderr}`);
    await writeFile(join(files, "vercel.json"), JSON.stringify({ git: { deploymentEnabled: false } }) + "\n");
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    git([`--work-tree=${files}`, "add", "--all", "--force", "."], env);
    return git(["write-tree"], env);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Current remote channel: null when the branch does not exist yet.
export function readChannel(tree) {
  if (!git(["ls-remote", "origin", `refs/heads/${CHANNEL}`])) return null;
  git(["fetch", "--quiet", "--no-tags", "origin", `refs/heads/${CHANNEL}`]);
  const commit = git(["rev-parse", "FETCH_HEAD"]);
  return {
    commit,
    version: JSON.parse(git(["show", `${commit}:package.json`])).version,
    matches: git(["rev-parse", `${commit}^{tree}`]) === tree,
  };
}

// Always a fast-forward: a concurrent change is rejected, never overwritten.
export function pushChannel(tree, message) {
  const parent = readChannel(tree)?.commit;
  const identity = { GIT_AUTHOR_NAME: "github-actions[bot]", GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com" };
  const commit = git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], {
    ...identity, GIT_COMMITTER_NAME: identity.GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL: identity.GIT_AUTHOR_EMAIL,
  });
  git(["push", "origin", `${commit}:refs/heads/${CHANNEL}`]);
  return commit;
}
