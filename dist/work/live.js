/* ─────────────────────────────────────────────────────────────────────────
 * Work profile — the Claude Code adapter (live collection, wired last).
 *
 * Routing: each hook checks `cadence pause` / CADENCE_PAUSED first (unchanged),
 * then `workProfileActive()`. When active, the hook calls one of the handlers
 * below INSTEAD of the legacy path: no music, environment, battery, typing,
 * weather or sampler code runs.
 *
 * What it collects, and only when a rule could use it:
 *   PostToolUse  Bash runs of Node's built-in test runner (`node --test`, or
 *                `npm test` whose output is node:test's summary) → outcome +
 *                opaque failure signature. Anything else is ignored; an
 *                unreadable run is recorded as "unknown", never as a failure.
 *   Stop         a checkpoint: short HEAD id. Never blocks, never outputs.
 *   Prompt       gap since the last prompt; git delta only after a long gap;
 *                calendar minutes (existing opt-in) and dirty-tree count only
 *                when a time edge is near; the explicit mode / budget.
 *
 * What leaves the machine: only the rendered <work_context> line, inside
 * Claude's context, when a rule fires. Nothing else; no new network calls.
 * ───────────────────────────────────────────────────────────────────────── */
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { loadConfig, loadProviders } from "../config.js";
import { getCalendarSignal } from "../providers/calendar.js";
import { isTestCommand } from "../posttool.js";
import { decideWork, renderWork, DEFAULT_CONFIG } from "./policy.js";
import { loadProject, saveProject, session, modeFor, opaque, latestSessionKey } from "./store.js";
const GIT_TIMEOUT_MS = 800;
const MIN = 60_000;
/* ── profile selection ─────────────────────────────────────────────────── */
export function profileFrom(envValue, cfg) {
    if (envValue === "work")
        return "work";
    if (envValue === "legacy" || envValue === "default")
        return "legacy";
    return cfg["profile"] === "work" ? "work" : "legacy";
}
export async function workProfileActive() {
    return profileFrom(process.env["CADENCE_PROFILE"], await loadConfig()) === "work";
}
/* ── git, bounded and fail-silent ──────────────────────────────────────── */
function git(cwd, args) {
    return new Promise((res) => {
        execFile("git", args, { cwd, timeout: GIT_TIMEOUT_MS, encoding: "utf-8" }, (err, out) => res(err ? null : String(out).trim()));
    });
}
export async function projectId(cwd) {
    const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
    return opaque(top || resolve(cwd));
}
const shortHead = (cwd) => git(cwd, ["rev-parse", "--short=7", "HEAD"]);
async function dirtyCount(cwd) {
    const out = await git(cwd, ["status", "--porcelain"]);
    return out == null ? null : out.split("\n").filter(Boolean).length;
}
async function delta(cwd, from) {
    const head = await shortHead(cwd);
    if (!head)
        return undefined;
    if (head === from)
        return { headNow: head, commitsSince: 0, filesChanged: 0 };
    const commits = await git(cwd, ["rev-list", "--count", `${from}..HEAD`]);
    const files = await git(cwd, ["diff", "--name-only", `${from}..HEAD`]);
    if (commits == null)
        return undefined; // history rewritten / unknown → no claim
    const d = { headNow: head, commitsSince: Number(commits) };
    if (files != null)
        d.filesChanged = files.split("\n").filter(Boolean).length;
    return d;
}
/* ── node:test output → outcome + signature ────────────────────────────── */
export function responseText(resp) {
    if (typeof resp === "string")
        return resp;
    if (resp && typeof resp === "object") {
        const r = resp;
        const parts = [r["stdout"], r["stderr"], r["output"]].filter((p) => typeof p === "string");
        if (parts.length)
            return parts.join("\n");
    }
    try {
        return JSON.stringify(resp) ?? "";
    }
    catch {
        return "";
    }
}
/** Outcome of a node:test run read from its own summary (spec `ℹ fail N` or
 * TAP `# fail N`). No summary → unknown. Signature = opaque hash of the
 * sorted failing test names; absent when names can't be read. */
export function readNodeTest(text) {
    const fail = /^(?:ℹ|#) fail (\d+)\s*$/m.exec(text);
    const tests = /^(?:ℹ|#) tests (\d+)\s*$/m.exec(text);
    if (!fail || !tests)
        return { outcome: "unknown" };
    if (Number(fail[1]) === 0)
        return { outcome: "pass" };
    const names = new Set();
    for (const m of text.matchAll(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?\s*$/gm)) {
        const n = m[1].trim();
        if (n && !/^failing tests:?$/i.test(n))
            names.add(n);
    }
    for (const m of text.matchAll(/^\s*not ok \d+ - (.+?)\s*$/gm))
        names.add(m[1].trim());
    const out = { outcome: "fail" };
    if (names.size)
        out.signature = opaque([...names].sort().join("\n"));
    return out;
}
export function isNodeTestCommand(cmd) {
    return isTestCommand(cmd) && (/\bnode\s+--test\b/.test(cmd) || /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/.test(cmd));
}
const sessionKey = (id) => opaque(id ?? "no-session");
function record(st, key, d) {
    const s = st.sessions[key];
    const sug = d.suggestion;
    s.lastDecision = { at: d.now, rule: sug?.rule ?? null, ...(sug ? { key: sug.key } : {}), trace: d.trace };
    if (sug)
        s.announced.push({ rule: sug.rule, key: sug.key, at: d.now });
}
/** Build the prompt-time observations. Probes run only when a rule could
 * use the answer. `bind` = this is a real prompt (binds a pending mode). */
export async function promptObservations(st, key, cwd, now, prompt, bind) {
    const s = session(st, key, now);
    const obs = {
        session: key,
        checks: s.checks,
        announced: s.announced,
        ...(prompt != null ? { prompt } : {}),
        ...(s.lastPromptAt != null ? { lastPromptAt: s.lastPromptAt } : {}),
        ...(s.checkpoint ? { checkpoint: s.checkpoint } : {}),
        ...(st.budgetEndsAt != null ? { budgetEndsAt: st.budgetEndsAt } : {}),
    };
    const mode = modeFor(st, key, now, bind);
    if (mode)
        obs.mode = mode;
    const lastCheck = s.checks.filter((c) => c.outcome !== "unknown").at(-1);
    if (lastCheck)
        obs.lastCheckPassed = lastCheck.outcome === "pass";
    const longGap = s.lastPromptAt != null && now - s.lastPromptAt > DEFAULT_CONFIG.continuityGapMin * MIN;
    if (longGap && s.checkpoint?.head) {
        const d = await delta(cwd, s.checkpoint.head);
        if (d)
            obs.delta = d;
    }
    const cal = await getCalendarSignal(await loadProviders(), new Date(now)).catch(() => null);
    if (cal)
        obs.calendarMinutes = cal.minutesToNextEvent; // minutes only — never the title
    const edgeSoon = (obs.calendarMinutes != null && obs.calendarMinutes <= DEFAULT_CONFIG.capacityMin) ||
        (obs.budgetEndsAt != null && obs.budgetEndsAt - now <= DEFAULT_CONFIG.capacityMin * MIN);
    if (edgeSoon) {
        const dirty = await dirtyCount(cwd);
        if (dirty != null)
            obs.unfinished = dirty > 0;
    }
    return obs;
}
export async function onPrompt(input, now = Date.now()) {
    const cwd = input.cwd ?? process.cwd();
    const pid = await projectId(cwd);
    const st = await loadProject(pid);
    const key = sessionKey(input.session_id);
    const obs = await promptObservations(st, key, cwd, now, input.prompt, true);
    const d = decideWork(obs, now);
    record(st, key, d);
    const s = st.sessions[key];
    s.lastPromptAt = now;
    s.updatedAt = now;
    await saveProject(pid, st, now);
    return renderWork(d);
}
export async function onPostTool(input, now = Date.now()) {
    if (input.tool_name !== "Bash")
        return "";
    const cmd = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
    if (!isNodeTestCommand(cmd))
        return "";
    const { outcome, signature } = readNodeTest(responseText(input.tool_response));
    const cwd = input.cwd ?? process.cwd();
    const pid = await projectId(cwd);
    const st = await loadProject(pid);
    const key = sessionKey(input.session_id);
    const s = session(st, key, now);
    const ev = {
        id: opaque(input.tool_use_id ?? `${key}:${cmd}:${now}`),
        at: now,
        session: key,
        check: opaque(cmd.replace(/\s+/g, " ").trim()),
        outcome,
        ...(signature ? { signature } : {}),
    };
    if (!s.checks.some((c) => c.id === ev.id))
        s.checks.push(ev);
    s.updatedAt = now;
    // Mid-loop only momentum is relevant: no mode, clock or recap here.
    const d = decideWork({ session: key, checks: s.checks, announced: s.announced }, now);
    record(st, key, d);
    await saveProject(pid, st, now);
    return renderWork(d);
}
export async function onStop(input, now = Date.now()) {
    const cwd = input.cwd ?? process.cwd();
    const pid = await projectId(cwd);
    const st = await loadProject(pid);
    const key = sessionKey(input.session_id);
    const s = session(st, key, now);
    const head = await shortHead(cwd);
    s.checkpoint = { at: now, session: key, ...(head ? { head } : {}) };
    s.updatedAt = now;
    await saveProject(pid, st, now);
}
export async function onSessionStart(input, now = Date.now()) {
    const cwd = input.cwd ?? process.cwd();
    const pid = await projectId(cwd);
    const st = await loadProject(pid);
    session(st, sessionKey(input.session_id), now); // a new session = a boundary: old counters don't carry over
    await saveProject(pid, st, now);
    return "cadence: work profile (experimental) — silent unless evidence is strong · `cadence work why` · off: `cadence work off`";
}
/** Read-only preview for the CLI: never writes state, never binds a mode. */
export async function preview(cwd, now = Date.now()) {
    const pid = await projectId(cwd);
    const st = await loadProject(pid);
    const key = latestSessionKey(st) ?? "preview";
    const obs = await promptObservations(st, key, cwd, now, undefined, false);
    const decision = decideWork(obs, now);
    return { block: renderWork(decision), decision, session: latestSessionKey(st) };
}
export function hookOutput(event, block) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: block } });
}
