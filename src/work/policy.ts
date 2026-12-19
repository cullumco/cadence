/* ─────────────────────────────────────────────────────────────────────────
 * Work profile — the experimental policy (CADENCE_PROFILE=work).
 *
 * A pure function: structured observations + a clock → zero or one
 * suggestion, plus an evidence trace saying which rules were considered,
 * what they saw, and why the others stayed quiet. The SAME function runs in
 * the offline replay (experiment arm D), `cadence work preview`, and the live
 * Claude Code hooks, so the experiment measures what actually ships.
 *
 * Four dimensions, evidence-gated:
 *   continuity  same session + gap > 30 min + a KNOWN change since the
 *               session's last checkpoint
 *   momentum    N consecutive completed runs of the same check, same failure
 *               signature, inside a bounded window in one session
 *   capacity    opted-in calendar event ≤ 15 min away, or an explicit time
 *               budget nearly spent — AND unfinished work worth checkpointing
 *   intent      an explicit, scoped mode the user chose (explore/ship/review)
 *
 * Hard rules (tested): never infers mood, frustration, fatigue, competence or
 * permission; never raises autonomy; never invents a cause; thin evidence →
 * silence; one suggestion at most; a repeated hint stays suppressed until the
 * evidence behind it changes.
 * ───────────────────────────────────────────────────────────────────────── */

export type Mode = "explore" | "ship" | "review";
export type RuleId = "intent.mode" | "momentum.repeat" | "capacity.checkpoint" | "continuity.delta";
export type DismissReason = "wrong" | "irrelevant" | "already-knew" | "bad-timing" | "other";

/** One completed (or unreadable) run of a recognized check. Opaque ids only:
 * `check` and `signature` are locally derived hashes, never raw text. */
export interface CheckEvent {
  id: string; // dedupe key — the same event seen twice counts once
  at: number;
  session: string;
  check: string; // opaque hash of the normalized command
  outcome: "pass" | "fail" | "unknown";
  signature?: string; // opaque hash of the failing test names (fail only)
  task?: string; // opaque task marker; a change resets momentum
}

export interface Checkpoint {
  at: number;
  session: string;
  head?: string; // short commit id at the checkpoint
}

/** What changed in the repo since the checkpoint — only facts the adapter
 * actually established. Absent = unknown (never "no change"). */
export interface RepoDelta {
  headNow?: string;
  commitsSince?: number;
  filesChanged?: number;
}

export interface ModeChoice {
  mode: Mode;
  session: string;
  setAt: number;
}

export interface Announcement {
  rule: RuleId;
  key: string; // evidence key — same key = same evidence = stay quiet
  at: number;
}

export interface WorkObservations {
  session: string;
  prompt?: string; // only used to detect an explicit conflict with a mode
  checks: CheckEvent[];
  lastPromptAt?: number; // previous prompt in THIS session
  checkpoint?: Checkpoint;
  delta?: RepoDelta;
  calendarMinutes?: number; // opted-in calendar: minutes to next event
  budgetEndsAt?: number; // explicit time budget (cadence work budget)
  unfinished?: boolean; // dirty tree / uncommitted work, if established
  lastCheckPassed?: boolean;
  mode?: ModeChoice;
  announced: Announcement[];
}

export interface PolicyConfig {
  continuityGapMin: number;
  momentumRuns: number;
  momentumWindowMin: number;
  capacityMin: number;
}

export const DEFAULT_CONFIG: PolicyConfig = {
  continuityGapMin: 30,
  momentumRuns: 3,
  momentumWindowMin: 20,
  capacityMin: 15,
};

export interface Suggestion {
  rule: RuleId;
  key: string;
  text: string; // the one line Claude sees
  facts: Record<string, string | number | boolean>;
  expiresAt: number;
}

export interface TraceEntry {
  rule: RuleId;
  outcome: "fired" | "quiet" | "suppressed";
  reason: string;
  facts?: Record<string, string | number | boolean>;
}

export interface WorkDecision {
  suggestion: Suggestion | null;
  trace: TraceEntry[];
  now: number;
}

const MIN = 60_000;

function fmtGap(ms: number): string {
  const m = Math.round(ms / MIN);
  if (m < 90) return `${m} minutes`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours`;
  return `${Math.round(h / 24)} days`;
}

/** Distinct events (first occurrence of each id wins), oldest first. */
export function dedupeChecks(events: CheckEvent[]): CheckEvent[] {
  const seen = new Set<string>();
  const out: CheckEvent[] = [];
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}

/* Explicit conflict between a standing mode and the request just typed.
 * Deliberately tiny: Claude interprets ordinary language; this only catches
 * the case where repeating the mode would fight a direct instruction. */
const NO_EDIT = /\b(review only|read[- ]only|don'?t (edit|change|touch|modify)|do not (edit|change|touch|modify)|no edits)\b/i;
const JUST_DO = /\b(just (ship|do) it|ship it now|skip the options)\b/i;

export function modeConflictsWithPrompt(mode: Mode, prompt: string | undefined): boolean {
  if (!prompt) return false;
  if (mode !== "review" && NO_EDIT.test(prompt)) return true;
  if (mode === "explore" && JUST_DO.test(prompt)) return true;
  return false;
}

const MODE_TEXT: Record<Mode, string> = {
  explore:
    "The user explicitly set this session to explore. Compare the real options and their tradeoffs before recommending one.",
  ship:
    "The user explicitly set this session to ship. Prefer one concrete recommendation and next step over a survey of options. This grants no extra permission to act.",
  review:
    "The user explicitly set this session to review. Report findings; do not edit files unless asked.",
};

function alreadyAnnounced(obs: WorkObservations, rule: RuleId, key: string): boolean {
  return obs.announced.some((a) => a.rule === rule && a.key === key);
}

type Candidate = { suggestion: Suggestion } | { quiet: string; facts?: TraceEntry["facts"] };

function evalIntent(obs: WorkObservations, now: number): Candidate {
  const m = obs.mode;
  if (!m) return { quiet: "no explicit mode" };
  if (m.session !== obs.session) return { quiet: "mode belongs to another session (expired at boundary)" };
  if (modeConflictsWithPrompt(m.mode, obs.prompt))
    return { quiet: "current request conflicts with the mode — request wins, omit", facts: { mode: m.mode } };
  const key = `${m.mode}@${m.setAt}`;
  if (alreadyAnnounced(obs, "intent.mode", key)) return { quiet: "already stated this mode in this session" };
  return {
    suggestion: {
      rule: "intent.mode",
      key,
      text: `${MODE_TEXT[m.mode]} If the current request says otherwise, follow the request.`,
      facts: { mode: m.mode },
      expiresAt: now + 4 * 60 * MIN,
    },
  };
}

function evalMomentum(obs: WorkObservations, now: number, cfg: PolicyConfig): Candidate {
  const windowStart = now - cfg.momentumWindowMin * MIN;
  const runs = dedupeChecks(obs.checks).filter(
    (e) => e.session === obs.session && e.outcome !== "unknown" && e.at <= now
  );
  const last = runs.at(-1);
  if (!last) return { quiet: "no completed check runs this session" };
  if (last.outcome === "pass") return { quiet: "most recent run passed" };

  // Walk back over runs of THIS check; stop at a pass, a new signature, or a
  // task change. Other checks interleaved don't break the streak.
  let streak = 0;
  let first = last;
  for (let i = runs.length - 1; i >= 0; i--) {
    const e = runs[i]!;
    if (e.check !== last.check) continue;
    if (e.outcome === "pass") break;
    if (e.signature == null || e.signature !== last.signature) break;
    if ((e.task ?? "") !== (last.task ?? "")) break;
    if (e.at < windowStart) break;
    streak++;
    first = e;
  }
  const facts = { runs: streak, windowMin: cfg.momentumWindowMin };
  if (last.signature == null) return { quiet: "failure signature unknown", facts };
  if (streak < cfg.momentumRuns) return { quiet: `only ${streak} matching failure(s)`, facts };
  const key = `${last.check}:${last.signature}:${first.id}`;
  if (alreadyAnnounced(obs, "momentum.repeat", key))
    return { quiet: "already pointed out this repeat; waiting for new evidence", facts };
  const spanMin = Math.max(1, Math.round((last.at - first.at) / MIN));
  return {
    suggestion: {
      rule: "momentum.repeat",
      key,
      text:
        `The same check has failed ${streak} times in a row with the same failure signature over ${spanMin} minutes. ` +
        "The cause is not known. Before another edit, consider one test that would tell two explanations apart.",
      facts: { runs: streak, spanMin },
      expiresAt: last.at + cfg.momentumWindowMin * MIN,
    },
  };
}

function evalCapacity(obs: WorkObservations, now: number, cfg: PolicyConfig): Candidate {
  const budgetMin = obs.budgetEndsAt != null ? Math.round((obs.budgetEndsAt - now) / MIN) : undefined;
  const cal = obs.calendarMinutes;
  const calSoon = cal != null && cal >= 0 && cal <= cfg.capacityMin;
  const budgetSoon = budgetMin != null && budgetMin >= 0 && budgetMin <= cfg.capacityMin;
  if (!calSoon && !budgetSoon) return { quiet: "no event or budget edge within the window" };
  if (obs.unfinished !== true) return { quiet: "no unfinished work established — nothing to checkpoint" };
  const minutes = calSoon ? cal! : budgetMin!;
  const source = calSoon ? "calendar" : "budget";
  const key = `${source}:${Math.floor((now + minutes * MIN) / (5 * MIN))}`;
  if (alreadyAnnounced(obs, "capacity.checkpoint", key)) return { quiet: "already offered a checkpoint for this edge" };
  const what = calSoon
    ? `The user's opted-in calendar shows an event in ${minutes} minutes`
    : `The user's stated time budget ends in ${minutes} minutes`;
  const tests = obs.lastCheckPassed === true ? " and the last check passed" : "";
  return {
    suggestion: {
      rule: "capacity.checkpoint",
      key,
      text:
        `${what}; there is uncommitted work${tests}. If it fits the request, mention a reversible stopping point. ` +
        "This says nothing about urgency: do not commit, stop, or rush on account of the clock.",
      facts: { source, minutes, lastCheckPassed: obs.lastCheckPassed === true },
      expiresAt: now + minutes * MIN,
    },
  };
}

function evalContinuity(obs: WorkObservations, now: number, cfg: PolicyConfig): Candidate {
  if (obs.lastPromptAt == null) return { quiet: "no earlier prompt in this session" };
  const gap = now - obs.lastPromptAt;
  if (gap <= cfg.continuityGapMin * MIN) return { quiet: "no break longer than the gap threshold" };
  const cp = obs.checkpoint;
  if (!cp || cp.session !== obs.session) return { quiet: "no same-session checkpoint" };
  const d = obs.delta;
  if (!d || d.headNow == null || cp.head == null) return { quiet: "change since checkpoint unknown" };
  const commits = d.commitsSince ?? 0;
  if (d.headNow === cp.head || commits === 0) return { quiet: "no change since the checkpoint" };
  const key = `${cp.head}..${d.headNow}`;
  if (alreadyAnnounced(obs, "continuity.delta", key)) return { quiet: "already mentioned this change" };
  const files = d.filesChanged != null ? `, touching ${d.filesChanged} file${d.filesChanged === 1 ? "" : "s"}` : "";
  return {
    suggestion: {
      rule: "continuity.delta",
      key,
      text:
        `Since this session's last checkpoint ${fmtGap(gap)} ago, ${commits} commit${commits === 1 ? "" : "s"} landed ` +
        `(${cp.head}..${d.headNow})${files}. Mention only what bears on the next step; skip a general recap.`,
      facts: { gapMin: Math.round(gap / MIN), commits, from: cp.head, to: d.headNow },
      expiresAt: now + 60 * MIN,
    },
  };
}

/* Priority when several could speak: an explicit user choice first, then the
 * evidence about the work in front of us, then the clock, then the recap.
 * The rest are recorded as suppressed, not lost. */
const ORDER: RuleId[] = ["intent.mode", "momentum.repeat", "capacity.checkpoint", "continuity.delta"];

export function decideWork(
  obs: WorkObservations,
  now: number,
  cfg: PolicyConfig = DEFAULT_CONFIG
): WorkDecision {
  const results: Record<RuleId, Candidate> = {
    "intent.mode": evalIntent(obs, now),
    "momentum.repeat": evalMomentum(obs, now, cfg),
    "capacity.checkpoint": evalCapacity(obs, now, cfg),
    "continuity.delta": evalContinuity(obs, now, cfg),
  };
  let suggestion: Suggestion | null = null;
  const trace: TraceEntry[] = [];
  for (const rule of ORDER) {
    const r = results[rule];
    if ("suggestion" in r) {
      if (!suggestion) {
        suggestion = r.suggestion;
        trace.push({ rule, outcome: "fired", reason: "evidence met", facts: r.suggestion.facts });
      } else {
        trace.push({ rule, outcome: "suppressed", reason: `lower priority than ${suggestion.rule}`, facts: r.suggestion.facts });
      }
    } else {
      trace.push({ rule, outcome: "quiet", reason: r.quiet, ...(r.facts ? { facts: r.facts } : {}) });
    }
  }
  return { suggestion, trace, now };
}

/** The minimal context block. Empty string = inject nothing. */
export function renderWork(decision: WorkDecision): string {
  const s = decision.suggestion;
  if (!s) return "";
  return `<work_context rule="${s.rule}">\n${s.text}\n</work_context>`;
}
