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
import { decideWork, renderWork, DEFAULT_CONFIG, type CheckEvent, type WorkDecision, type WorkObservations } from "./policy.js";
import { loadProject, saveProject, session, modeFor, opaque, latestSessionKey, type ProjectState } from "./store.js";

const GIT_TIMEOUT_MS = 800;
const MIN = 60_000;

/* ── profile selection ─────────────────────────────────────────────────── */
export function profileFrom(envValue: string | undefined, cfg: Record<string, unknown>): "work" | "legacy" {
  if (envValue === "work") return "work";
  if (envValue === "legacy" || envValue === "default") return "legacy";
  return cfg["profile"] === "work" ? "work" : "legacy";
}

export async function workProfileActive(): Promise<boolean> {
  return profileFrom(process.env["CADENCE_PROFILE"], await loadConfig()) === "work";
}

/* ── git, bounded and fail-silent ──────────────────────────────────────── */
function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((res) => {
    execFile("git", args, { cwd, timeout: GIT_TIMEOUT_MS, encoding: "utf-8" }, (err, out) => res(err ? null : String(out).trim()));
  });
}

export async function projectId(cwd: string): Promise<string> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return opaque(top || resolve(cwd));
}

const shortHead = (cwd: string) => git(cwd, ["rev-parse", "--short=7", "HEAD"]);

async function dirtyCount(cwd: string): Promise<number | null> {
  const out = await git(cwd, ["status", "--porcelain"]);
  return out == null ? null : out.split("\n").filter(Boolean).length;
}

async function delta(cwd: string, from: string): Promise<WorkObservations["delta"]> {
  const head = await shortHead(cwd);
  if (!head) return undefined;
  if (head === from) return { headNow: head, commitsSince: 0, filesChanged: 0 };
  const commits = await git(cwd, ["rev-list", "--count", `${from}..HEAD`]);
  const files = await git(cwd, ["diff", "--name-only", `${from}..HEAD`]);
  if (commits == null) return undefined; // history rewritten / unknown → no claim
  const d: NonNullable<WorkObservations["delta"]> = { headNow: head, commitsSince: Number(commits) };
  if (files != null) d.filesChanged = files.split("\n").filter(Boolean).length;
  return d;
}

/* ── node:test output → outcome + signature ────────────────────────────── */
export function responseText(resp: unknown): string {
  if (typeof resp === "string") return resp;
  if (resp && typeof resp === "object") {
    const r = resp as Record<string, unknown>;
    const parts = [r["stdout"], r["stderr"], r["output"]].filter((p): p is string => typeof p === "string");
    if (parts.length) return parts.join("\n");
  }
  try {
    return JSON.stringify(resp) ?? "";
  } catch {
    return "";
  }
}

/** Outcome of a node:test run read from its own summary (spec `ℹ fail N` or
 * TAP `# fail N`). No summary → unknown. Signature = opaque hash of the
 * sorted failing test names; absent when names can't be read. */
export function readNodeTest(text: string): { outcome: CheckEvent["outcome"]; signature?: string } {
  const fail = /^(?:ℹ|#) fail (\d+)\s*$/m.exec(text);
  const tests = /^(?:ℹ|#) tests (\d+)\s*$/m.exec(text);
  if (!fail || !tests) return { outcome: "unknown" };
  if (Number(fail[1]) === 0) return { outcome: "pass" };
  const names = new Set<string>();
  for (const m of text.matchAll(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?\s*$/gm)) {
    const n = m[1]!.trim();
    if (n && !/^failing tests:?$/i.test(n)) names.add(n);
  }
  for (const m of text.matchAll(/^\s*not ok \d+ - (.+?)\s*$/gm)) names.add(m[1]!.trim());
  const out: { outcome: CheckEvent["outcome"]; signature?: string } = { outcome: "fail" };
  if (names.size) out.signature = opaque([...names].sort().join("\n"));
  return out;
}

export function isNodeTestCommand(cmd: string): boolean {
  return isTestCommand(cmd) && (/\bnode\s+--test\b/.test(cmd) || /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/.test(cmd));
}

/* ── handlers ──────────────────────────────────────────────────────────── */
export interface HookInput {
  cwd?: string;
  session_id?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: { command?: unknown };
  tool_response?: unknown;
  tool_use_id?: string;
}

const sessionKey = (id: string | undefined) => opaque(id ?? "no-session");

function record(st: ProjectState, key: string, d: WorkDecision): void {
  const s = st.sessions[key]!;
  const sug = d.suggestion;
  s.lastDecision = { at: d.now, rule: sug?.rule ?? null, ...(sug ? { key: sug.key } : {}), trace: d.trace };
  if (sug) s.announced.push({ rule: sug.rule, key: sug.key, at: d.now });
}

/** Build the prompt-time observations. Probes run only when a rule could
 * use the answer. `bind` = this is a real prompt (binds a pending mode). */
export async function promptObservations(st: ProjectState, key: string, cwd: string, now: number, prompt: string | undefined, bind: boolean): Promise<WorkObservations> {
  const s = session(st, key, now);
  const obs: WorkObservations = {
    session: key,
    checks: s.checks,
    announced: s.announced,
    ...(prompt != null ? { prompt } : {}),
    ...(s.lastPromptAt != null ? { lastPromptAt: s.lastPromptAt } : {}),
    ...(s.checkpoint ? { checkpoint: s.checkpoint } : {}),
    ...(st.budgetEndsAt != null ? { budgetEndsAt: st.budgetEndsAt } : {}),
  };
  const mode = modeFor(st, key, now, bind);
  if (mode) obs.mode = mode;
  const lastCheck = s.checks.filter((c) => c.outcome !== "unknown").at(-1);
  if (lastCheck) obs.lastCheckPassed = lastCheck.outcome === "pass";

  const longGap = s.lastPromptAt != null && now - s.lastPromptAt > DEFAULT_CONFIG.continuityGapMin * MIN;
  if (longGap && s.checkpoint?.head) {
    const d = await delta(cwd, s.checkpoint.head);
    if (d) obs.delta = d;
  }
  const cal = await getCalendarSignal(await loadProviders(), new Date(now)).catch(() => null);
  if (cal) obs.calendarMinutes = cal.minutesToNextEvent; // minutes only — never the title
  const edgeSoon =
    (obs.calendarMinutes != null && obs.calendarMinutes <= DEFAULT_CONFIG.capacityMin) ||
    (obs.budgetEndsAt != null && obs.budgetEndsAt - now <= DEFAULT_CONFIG.capacityMin * MIN);
  if (edgeSoon) {
    const dirty = await dirtyCount(cwd);
    if (dirty != null) obs.unfinished = dirty > 0;
  }
  return obs;
}

export async function onPrompt(input: HookInput, now: number = Date.now()): Promise<string> {
  const cwd = input.cwd ?? process.cwd();
  const pid = await projectId(cwd);
  const st = await loadProject(pid);
  const key = sessionKey(input.session_id);
  const obs = await promptObservations(st, key, cwd, now, input.prompt, true);
  const d = decideWork(obs, now);
  record(st, key, d);
  const s = st.sessions[key]!;
  s.lastPromptAt = now;
  s.updatedAt = now;
  await saveProject(pid, st, now);
  return renderWork(d);
}

export async function onPostTool(input: HookInput, now: number = Date.now()): Promise<string> {
  if (input.tool_name !== "Bash") return "";
  const cmd = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
  if (!isNodeTestCommand(cmd)) return "";
  const { outcome, signature } = readNodeTest(responseText(input.tool_response));
  const cwd = input.cwd ?? process.cwd();
  const pid = await projectId(cwd);
  const st = await loadProject(pid);
  const key = sessionKey(input.session_id);
  const s = session(st, key, now);
  const ev: CheckEvent = {
    id: opaque(input.tool_use_id ?? `${key}:${cmd}:${now}`),
    at: now,
    session: key,
    check: opaque(cmd.replace(/\s+/g, " ").trim()),
    outcome,
    ...(signature ? { signature } : {}),
  };
  if (!s.checks.some((c) => c.id === ev.id)) s.checks.push(ev);
  s.updatedAt = now;
  // Mid-loop only momentum is relevant: no mode, clock or recap here.
  const d = decideWork({ session: key, checks: s.checks, announced: s.announced }, now);
  record(st, key, d);
  await saveProject(pid, st, now);
  return renderWork(d);
}

export async function onStop(input: HookInput, now: number = Date.now()): Promise<void> {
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

export async function onSessionStart(input: HookInput, now: number = Date.now()): Promise<string> {
  const cwd = input.cwd ?? process.cwd();
  const pid = await projectId(cwd);
  const st = await loadProject(pid);
  session(st, sessionKey(input.session_id), now); // a new session = a boundary: old counters don't carry over
  await saveProject(pid, st, now);
  return "cadence: work profile (experimental) — silent unless evidence is strong · `cadence work why` · off: `cadence work off`";
}

/** Read-only preview for the CLI: never writes state, never binds a mode. */
export async function preview(cwd: string, now: number = Date.now()): Promise<{ block: string; decision: WorkDecision; session: string | null }> {
  const pid = await projectId(cwd);
  const st = await loadProject(pid);
  const key = latestSessionKey(st) ?? "preview";
  const obs = await promptObservations(st, key, cwd, now, undefined, false);
  const decision = decideWork(obs, now);
  return { block: renderWork(decision), decision, session: latestSessionKey(st) };
}

export function hookOutput(event: "UserPromptSubmit" | "PostToolUse", block: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: block } });
}
