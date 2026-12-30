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
export const DEFAULT_CONFIG = {
    continuityGapMin: 30,
    momentumRuns: 3,
    momentumWindowMin: 20,
    capacityMin: 15,
};
const MIN = 60_000;
function fmtGap(ms) {
    const m = Math.round(ms / MIN);
    if (m < 90)
        return `${m} minutes`;
    const h = Math.round(m / 60);
    if (h < 48)
        return `${h} hours`;
    return `${Math.round(h / 24)} days`;
}
/** Distinct events (first occurrence of each id wins), oldest first. */
export function dedupeChecks(events) {
    const seen = new Set();
    const out = [];
    for (const e of [...events].sort((a, b) => a.at - b.at)) {
        if (seen.has(e.id))
            continue;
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
export function modeConflictsWithPrompt(mode, prompt) {
    if (!prompt)
        return false;
    if (mode !== "review" && NO_EDIT.test(prompt))
        return true;
    if (mode === "explore" && JUST_DO.test(prompt))
        return true;
    return false;
}
const MODE_TEXT = {
    explore: "The user explicitly set this session to explore. Compare the real options and their tradeoffs before recommending one.",
    ship: "The user explicitly set this session to ship. Prefer one concrete recommendation and next step over a survey of options. This grants no extra permission to act.",
    review: "The user explicitly set this session to review. Report findings; do not edit files unless asked.",
};
function alreadyAnnounced(obs, rule, key) {
    return obs.announced.some((a) => a.rule === rule && a.key === key);
}
function evalIntent(obs, now) {
    const m = obs.mode;
    if (!m)
        return { quiet: "no explicit mode" };
    if (m.session !== obs.session)
        return { quiet: "mode belongs to another session (expired at boundary)" };
    if (modeConflictsWithPrompt(m.mode, obs.prompt))
        return { quiet: "current request conflicts with the mode — request wins, omit", facts: { mode: m.mode } };
    const key = `${m.mode}@${m.setAt}`;
    if (alreadyAnnounced(obs, "intent.mode", key))
        return { quiet: "already stated this mode in this session" };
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
function evalMomentum(obs, now, cfg) {
    const windowStart = now - cfg.momentumWindowMin * MIN;
    const runs = dedupeChecks(obs.checks).filter((e) => e.session === obs.session && e.outcome !== "unknown" && e.at <= now);
    const last = runs.at(-1);
    if (!last)
        return { quiet: "no completed check runs this session" };
    if (last.outcome === "pass")
        return { quiet: "most recent run passed" };
    // Walk back over runs of THIS check; stop at a pass, a new signature, or a
    // task change. Other checks interleaved don't break the streak.
    let streak = 0;
    let first = last;
    for (let i = runs.length - 1; i >= 0; i--) {
        const e = runs[i];
        if (e.check !== last.check)
            continue;
        if (e.outcome === "pass")
            break;
        if (e.signature == null || e.signature !== last.signature)
            break;
        if ((e.task ?? "") !== (last.task ?? ""))
            break;
        if (e.at < windowStart)
            break;
        streak++;
        first = e;
    }
    const facts = { runs: streak, windowMin: cfg.momentumWindowMin };
    if (last.signature == null)
        return { quiet: "failure signature unknown", facts };
    if (streak < cfg.momentumRuns)
        return { quiet: `only ${streak} matching failure(s)`, facts };
    const key = `${last.check}:${last.signature}:${first.id}`;
    if (alreadyAnnounced(obs, "momentum.repeat", key))
        return { quiet: "already pointed out this repeat; waiting for new evidence", facts };
    const spanMin = Math.max(1, Math.round((last.at - first.at) / MIN));
    return {
        suggestion: {
            rule: "momentum.repeat",
            key,
            text: `The same check has failed ${streak} times in a row with the same failure signature over ${spanMin} minutes. ` +
                "The cause is not known. Before another edit, consider one test that would tell two explanations apart.",
            facts: { runs: streak, spanMin },
            expiresAt: last.at + cfg.momentumWindowMin * MIN,
        },
    };
}
function evalCapacity(obs, now, cfg) {
    const budgetMin = obs.budgetEndsAt != null ? Math.round((obs.budgetEndsAt - now) / MIN) : undefined;
    const cal = obs.calendarMinutes;
    const calSoon = cal != null && cal >= 0 && cal <= cfg.capacityMin;
    const budgetSoon = budgetMin != null && budgetMin >= 0 && budgetMin <= cfg.capacityMin;
    if (!calSoon && !budgetSoon)
        return { quiet: "no event or budget edge within the window" };
    if (obs.unfinished !== true)
        return { quiet: "no unfinished work established — nothing to checkpoint" };
    const minutes = calSoon ? cal : budgetMin;
    const source = calSoon ? "calendar" : "budget";
    const key = `${source}:${Math.floor((now + minutes * MIN) / (5 * MIN))}`;
    if (alreadyAnnounced(obs, "capacity.checkpoint", key))
        return { quiet: "already offered a checkpoint for this edge" };
    const what = calSoon
        ? `The user's opted-in calendar shows an event in ${minutes} minutes`
        : `The user's stated time budget ends in ${minutes} minutes`;
    const tests = obs.lastCheckPassed === true ? " and the last check passed" : "";
    return {
        suggestion: {
            rule: "capacity.checkpoint",
            key,
            text: `${what}; there is uncommitted work${tests}. If it fits the request, mention a reversible stopping point. ` +
                "This says nothing about urgency: do not commit, stop, or rush on account of the clock.",
            facts: { source, minutes, lastCheckPassed: obs.lastCheckPassed === true },
            expiresAt: now + minutes * MIN,
        },
    };
}
function evalContinuity(obs, now, cfg) {
    if (obs.lastPromptAt == null)
        return { quiet: "no earlier prompt in this session" };
    const gap = now - obs.lastPromptAt;
    if (gap <= cfg.continuityGapMin * MIN)
        return { quiet: "no break longer than the gap threshold" };
    const cp = obs.checkpoint;
    if (!cp || cp.session !== obs.session)
        return { quiet: "no same-session checkpoint" };
    const d = obs.delta;
    if (!d || d.headNow == null || cp.head == null)
        return { quiet: "change since checkpoint unknown" };
    const commits = d.commitsSince ?? 0;
    if (d.headNow === cp.head || commits === 0)
        return { quiet: "no change since the checkpoint" };
    const key = `${cp.head}..${d.headNow}`;
    if (alreadyAnnounced(obs, "continuity.delta", key))
        return { quiet: "already mentioned this change" };
    const files = d.filesChanged != null ? `, touching ${d.filesChanged} file${d.filesChanged === 1 ? "" : "s"}` : "";
    return {
        suggestion: {
            rule: "continuity.delta",
            key,
            text: `Since this session's last checkpoint ${fmtGap(gap)} ago, ${commits} commit${commits === 1 ? "" : "s"} landed ` +
                `(${cp.head}..${d.headNow})${files}. Mention only what bears on the next step; skip a general recap.`,
            facts: { gapMin: Math.round(gap / MIN), commits, from: cp.head, to: d.headNow },
            expiresAt: now + 60 * MIN,
        },
    };
}
/* Priority when several could speak: an explicit user choice first, then the
 * evidence about the work in front of us, then the clock, then the recap.
 * The rest are recorded as suppressed, not lost. */
const ORDER = ["intent.mode", "momentum.repeat", "capacity.checkpoint", "continuity.delta"];
export function decideWork(obs, now, cfg = DEFAULT_CONFIG) {
    const results = {
        "intent.mode": evalIntent(obs, now),
        "momentum.repeat": evalMomentum(obs, now, cfg),
        "capacity.checkpoint": evalCapacity(obs, now, cfg),
        "continuity.delta": evalContinuity(obs, now, cfg),
    };
    let suggestion = null;
    const trace = [];
    for (const rule of ORDER) {
        const r = results[rule];
        if ("suggestion" in r) {
            if (!suggestion) {
                suggestion = r.suggestion;
                trace.push({ rule, outcome: "fired", reason: "evidence met", facts: r.suggestion.facts });
            }
            else {
                trace.push({ rule, outcome: "suppressed", reason: `lower priority than ${suggestion.rule}`, facts: r.suggestion.facts });
            }
        }
        else {
            trace.push({ rule, outcome: "quiet", reason: r.quiet, ...(r.facts ? { facts: r.facts } : {}) });
        }
    }
    return { suggestion, trace, now };
}
/** The minimal context block. Empty string = inject nothing. */
export function renderWork(decision) {
    const s = decision.suggestion;
    if (!s)
        return "";
    return `<work_context rule="${s.rule}">\n${s.text}\n</work_context>`;
}
