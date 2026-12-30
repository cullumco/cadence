/* ─────────────────────────────────────────────────────────────────────────
 * Work-profile state: one small JSON file per project under
 * ~/.cadence/work/ (dir 0700, files 0600, atomic replace).
 *
 * Stored: bounded counters, timestamps, opaque ids (sha256 prefixes of the
 * project root, session id, command and failing test names), short commit
 * ids, the last decision trace. Never stored: prompts, commands, output,
 * paths, calendar titles, transcripts.
 *
 * Missing, stale or corrupt state degrades to "nothing known" — silence.
 * ───────────────────────────────────────────────────────────────────────── */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
export const workDir = () => join(homedir(), ".cadence", "work");
export const opaque = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
export const LIMITS = {
    checksPerSession: 50,
    checkMaxAgeMs: 24 * 3600_000,
    sessions: 10,
    sessionMaxAgeMs: 7 * 24 * 3600_000,
    announced: 20,
    dismissals: 50,
    modeTtlMs: 12 * 3600_000, // an unbound mode never outlives a working day
};
export const emptyProject = () => ({ v: 1, sessions: {}, dismissals: [] });
export function projectFile(projectId) {
    return join(workDir(), `${projectId}.json`);
}
function isObj(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
}
export async function loadProject(projectId) {
    try {
        const raw = JSON.parse(await readFile(projectFile(projectId), "utf-8"));
        if (!isObj(raw) || raw["v"] !== 1 || !isObj(raw["sessions"]))
            return emptyProject();
        const st = raw;
        if (!Array.isArray(st.dismissals))
            st.dismissals = [];
        for (const s of Object.values(st.sessions)) {
            if (!Array.isArray(s.checks))
                s.checks = [];
            if (!Array.isArray(s.announced))
                s.announced = [];
        }
        return st;
    }
    catch {
        return emptyProject();
    }
}
/** Expire and bound everything. Pure. */
export function prune(st, now) {
    const sessions = Object.entries(st.sessions)
        .filter(([, s]) => now - s.updatedAt <= LIMITS.sessionMaxAgeMs)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, LIMITS.sessions)
        .map(([k, s]) => [
        k,
        {
            ...s,
            checks: s.checks.filter((c) => now - c.at <= LIMITS.checkMaxAgeMs).slice(-LIMITS.checksPerSession),
            announced: s.announced.slice(-LIMITS.announced),
        },
    ]);
    const out = { v: 1, sessions: Object.fromEntries(sessions), dismissals: st.dismissals.slice(-LIMITS.dismissals) };
    if (st.mode && (st.mode.session !== null || now - st.mode.setAt <= LIMITS.modeTtlMs))
        out.mode = st.mode;
    if (st.budgetEndsAt != null && st.budgetEndsAt > now)
        out.budgetEndsAt = st.budgetEndsAt;
    return out;
}
export async function saveProject(projectId, st, now) {
    try {
        await mkdir(workDir(), { recursive: true, mode: 0o700 });
        const file = projectFile(projectId);
        const tmp = `${file}.${process.pid}.${now}.tmp`;
        await writeFile(tmp, JSON.stringify(prune(st, now)), { encoding: "utf-8", mode: 0o600 });
        await rename(tmp, file); // atomic: a reader sees the old file or the new one
    }
    catch {
        // best effort — a lost write means a hint may repeat, never a crash
    }
}
export function session(st, key, now) {
    let s = st.sessions[key];
    if (!s) {
        s = { startedAt: now, updatedAt: now, checks: [], announced: [] };
        st.sessions[key] = s;
    }
    return s;
}
export function latestSessionKey(st) {
    const e = Object.entries(st.sessions).sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
    return e ? e[0] : null;
}
/** The mode as the policy sees it: bound to a session, or bound now. */
export function modeFor(st, key, now, bind) {
    const m = st.mode;
    if (!m)
        return undefined;
    if (m.session === null) {
        if (now - m.setAt > LIMITS.modeTtlMs)
            return undefined;
        if (bind)
            m.session = key;
        return { mode: m.mode, session: key, setAt: m.setAt };
    }
    return { mode: m.mode, session: m.session, setAt: m.setAt };
}
export async function resetProject(projectId) {
    await rm(projectFile(projectId), { force: true });
}
export async function resetAll() {
    await rm(workDir(), { recursive: true, force: true });
}
