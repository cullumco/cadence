import { compareVersions } from "./release-policy.mjs";

// Effects are injected so ordering and retries are tested without touching
// GitHub. The release (immutable record + tarball) comes first; moving the
// channel branch is what ships to plugin users, so it comes last.
export async function publishVerified({ meta, target, integrity, github, releaseIntegrity, createRelease, channel, updateChannel }) {
  const tagCommit = async () => {
    const ref = await github(`git/ref/tags/${meta.tag}`);
    return ref ? github(`commits/${meta.tag}`) : null;
  };
  const existingTag = await tagCommit();
  if (existingTag && existingTag.sha !== target) throw new Error(`${meta.tag} already points to a different commit; bump the version.`);
  const existing = await github(`releases/tags/${meta.tag}`);
  if (existing) {
    if (!existingTag || existing.draft || existing.prerelease) throw new Error("Existing GitHub release does not match this stable release.");
    if ((await releaseIntegrity()) !== integrity) throw new Error("The GitHub release already has different bytes for this version; bump the version.");
  }
  const current = await channel();
  if (current && compareVersions(meta.version, current.version) < 0) throw new Error("Refusing to move the release branch back to an older version.");

  if (!existing) await createRelease();
  if ((await tagCommit())?.sha !== target) throw new Error("Published GitHub tag does not match the tested commit.");
  if (!current?.matches) {
    await updateChannel();
    if (!(await channel())?.matches) throw new Error("The release branch does not hold the tested package.");
  }
  return { state: existing && current?.matches ? "already-published" : "published" };
}
