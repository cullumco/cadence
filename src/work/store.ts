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
import type { Announcement, CheckEvent, Checkpoint, Mode, ModeChoice, TraceEntry, RuleId, DismissReason } from "./policy.js";

export const workDir = () => join(homedir(), ".cadence", "work");

export const opaque = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

export const LIMITS = {
  checksPerSession: 50,
  checkMaxAgeMs: 24 * 3600_000,
  sessions: 10,
  sessionMaxAgeMs: 7 * 24 * 3600_000,
  announced: 20,
  dismissals: 50,
  modeTtlMs: 12 * 3600_000, // an unbound mode never outlives a working day
};

export interface SessionState {
  startedAt: number;
  updatedAt: number;
  lastPromptAt?: number;
  checks: CheckEvent[];
  checkpoint?: Checkpoint;
  announced: Announcement[];
  lastDecision?: { at: number; rule: RuleId | null; key?: string; trace: TraceEntry[] };
}

export interface ProjectState {
  v: 1;
  sessions: Record<string, SessionState>;
  mode?: { mode: Mode; session: string | null; setAt: number }; // session null = binds on the next prompt
  budgetEndsAt?: number;
  dismissals: { at: number; rule: RuleId; reason: DismissReason }[];
}

export const emptyProject = (): ProjectState => ({ v: 1, sessions: {}, dismissals: [] });

export function projectFile(projectId: string): string {
  return join(workDir(), `${projectId}.json`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export async function loadProject(projectId: string): Promise<ProjectState> {
  try {
    const raw = JSON.parse(await readFile(projectFile(projectId), "utf-8")) as unknown;
    if (!isObj(raw) || raw["v"] !== 1 || !isObj(raw["sessions"])) return emptyProject();
    const st = raw as unknown as ProjectState;
    if (!Array.isArray(st.dismissals)) st.dismissals = [];
    for (const s of Object.values(st.sessions)) {
      if (!Array.isArray(s.checks)) s.checks = [];
      if (!Array.isArray(s.announced)) s.announced = [];
    }
    return st;
  } catch {
    return emptyProject();
  }
}

/** Expire and bound everything. Pure. */
export function prune(st: ProjectState, now: number): ProjectState {
  const sessions = Object.entries(st.sessions)
    .filter(([, s]) => now - s.updatedAt <= LIMITS.sessionMaxAgeMs)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, LIMITS.sessions)
    .map(([k, s]): [string, SessionState] => [
      k,
      {
        ...s,
        checks: s.checks.filter((c) => now - c.at <= LIMITS.checkMaxAgeMs).slice(-LIMITS.checksPerSession),
        announced: s.announced.slice(-LIMITS.announced),
      },
    ]);
  const out: ProjectState = { v: 1, sessions: Object.fromEntries(sessions), dismissals: st.dismissals.slice(-LIMITS.dismissals) };
  if (st.mode && (st.mode.session !== null || now - st.mode.setAt <= LIMITS.modeTtlMs)) out.mode = st.mode;
  if (st.budgetEndsAt != null && st.budgetEndsAt > now) out.budgetEndsAt = st.budgetEndsAt;
  return out;
}

export async function saveProject(projectId: string, st: ProjectState, now: number): Promise<void> {
  try {
    await mkdir(workDir(), { recursive: true, mode: 0o700 });
    const file = projectFile(projectId);
    const tmp = `${file}.${process.pid}.${now}.tmp`;
    await writeFile(tmp, JSON.stringify(prune(st, now)), { encoding: "utf-8", mode: 0o600 });
    await rename(tmp, file); // atomic: a reader sees the old file or the new one
  } catch {
    // best effort — a lost write means a hint may repeat, never a crash
  }
}

export function session(st: ProjectState, key: string, now: number): SessionState {
  let s = st.sessions[key];
  if (!s) {
    s = { startedAt: now, updatedAt: now, checks: [], announced: [] };
    st.sessions[key] = s;
  }
  return s;
}

export function latestSessionKey(st: ProjectState): string | null {
  const e = Object.entries(st.sessions).sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
  return e ? e[0] : null;
}

/** The mode as the policy sees it: bound to a session, or bound now. */
export function modeFor(st: ProjectState, key: string, now: number, bind: boolean): ModeChoice | undefined {
  const m = st.mode;
  if (!m) return undefined;
  if (m.session === null) {
    if (now - m.setAt > LIMITS.modeTtlMs) return undefined;
    if (bind) m.session = key;
    return { mode: m.mode, session: key, setAt: m.setAt };
  }
  return { mode: m.mode, session: m.session, setAt: m.setAt };
}

export async function resetProject(projectId: string): Promise<void> {
  await rm(projectFile(projectId), { force: true });
}

export async function resetAll(): Promise<void> {
  await rm(workDir(), { recursive: true, force: true });
}
