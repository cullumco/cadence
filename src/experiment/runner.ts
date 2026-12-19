/* ─────────────────────────────────────────────────────────────────────────
 * Experiment runner: plan → (pilot) → calls → blinded responses.
 *
 * Offline by default. The fake runner exercises the full path with no
 * credentials and no network. The live runner spawns `claude -p` only when
 * the caller passed --live plus a model, seed, cost ceiling and call cap.
 *
 * Run directory layout (gitignored, local only):
 *   <run>/run.json          run settings + provenance (no arm mapping)
 *   <run>/responses.json    anonymous responses (opaque ids, no arms)
 *   <run>/ratings.json      your scores
 *   <run>/lock.json         written by `lock`; ratings are frozen after it
 *   <run>/sealed/           arm mapping, inputs, context blocks, call
 *                           metadata, audit. Do not open before you lock.
 * ───────────────────────────────────────────────────────────────────────── */
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURES, type Fixture } from "./fixtures.js";
import { composeInput, armsFor, sha, INSTRUCTIONS_SHA, type ArmId, type ArmInput } from "./arms.js";
import { DEFAULT_CONFIG } from "../work/policy.js";

/* ── deterministic randomness: a seed reproduces ORDER, never model text ── */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: T[], rand: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Independent stream per purpose + fixture, so call order and response
 * order never correlate. */
export function subSeed(seed: number, label: string): number {
  return parseInt(sha(`${seed}:${label}`).slice(0, 8), 16);
}

/* ── plan ──────────────────────────────────────────────────────────────── */
export const callKey = (fixture: string, inputSha: string) => `${fixture}:${inputSha}`;
export interface PlannedCall {
  inputSha: string;
  fixture: string;
  arms: ArmId[]; // >1 when arms share a byte-identical input (reused call)
}

export interface Plan {
  inputs: ArmInput[]; // fixtures × arms
  calls: PlannedCall[]; // unique inputs, in randomized call order; pilot fixture first
  pilotFixture: string;
}

export function buildPlan(seed: number, modeControls: boolean, fixtures: Fixture[] = FIXTURES): Plan {
  const inputs: ArmInput[] = [];
  for (const f of fixtures) for (const arm of armsFor(f, modeControls)) inputs.push(composeInput(f, arm));

  // Reuse is per fixture: B and D with a byte-identical input are the same
  // condition (a tie by construction). Matched pairs share history, but each
  // fixture still gets its own samples, so the rater never sees a repeat.
  const byKey = new Map<string, PlannedCall>();
  for (const i of inputs) {
    const key = callKey(i.fixture, i.inputSha);
    const existing = byKey.get(key);
    if (existing) existing.arms.push(i.arm);
    else byKey.set(key, { inputSha: i.inputSha, fixture: i.fixture, arms: [i.arm] });
  }
  const order = shuffle([...byKey.values()], prng(subSeed(seed, "call-order")));
  const pilotFixture = order[0]!.fixture;
  const calls = [...order.filter((c) => c.fixture === pilotFixture), ...order.filter((c) => c.fixture !== pilotFixture)];
  return { inputs, calls, pilotFixture };
}

/* ── model runners ─────────────────────────────────────────────────────── */
export interface CallResult {
  ok: boolean;
  text?: string;
  error?: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number; // wall time of the child process
  apiMs?: number; // model time as reported by the CLI
  model?: string;
  isolation?: { verified: boolean; detail: string };
}

export interface CallOptions {
  model: string;
  effort?: string;
  budgetUsd: number; // per-call ceiling passed to the CLI
  timeoutMs: number;
}

export type ModelRunner = (input: string, opts: CallOptions) => Promise<CallResult>;

/** Deterministic, offline. Exists to prove the plumbing, never as evidence. */
export const fakeRunner: ModelRunner = async (input, opts) => {
  const h = sha(input).slice(0, 8);
  const req = /<current_request>\n([\s\S]*?)\n<\/current_request>/.exec(input)?.[1] ?? "";
  return {
    ok: true,
    text: `[FAKE RESPONSE ${h}] Synthetic reply to "${req}". Not model output.`,
    costUsd: 0,
    inputTokens: Math.ceil(input.length / 4),
    outputTokens: 20,
    durationMs: 1,
    apiMs: 0,
    model: `fake:${opts.model}`,
    isolation: { verified: true, detail: "fake runner (no subprocess)" },
  };
};

/* Flags the live runner depends on. If the installed CLI lacks any of them,
 * isolation cannot be established and the run refuses to start. */
export const REQUIRED_FLAGS = [
  "--print",
  "--output-format",
  "--tools",
  "--strict-mcp-config",
  "--safe-mode",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--max-budget-usd",
  "--model",
];

export function missingFlags(helpText: string): string[] {
  return REQUIRED_FLAGS.filter((f) => !helpText.includes(f));
}

export function claudeArgs(opts: CallOptions): string[] {
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--model", opts.model,
    "--tools", "", // no built-in tools
    "--strict-mcp-config", // no MCP servers (none passed)
    "--safe-mode", // no CLAUDE.md, skills, plugins, hooks, output styles, memory
    "--disable-slash-commands",
    "--no-session-persistence", // fresh and never resumable
    "--permission-mode", "dontAsk",
    "--max-budget-usd", opts.budgetUsd.toFixed(4),
  ];
  if (opts.effort) args.push("--effort", opts.effort);
  return args;
}

export const CHILD_ENV_OVERRIDES: Record<string, string> = {
  CADENCE_PAUSED: "1", // defense in depth: the live Cadence hook stays silent
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000", // identical output limit for every arm
};

/** Parse stream-json output. Isolation is verified from the CLI's own init
 * event: no tools, no MCP servers, no plugins. Anything else fails closed. */
export function parseStream(stdout: string): CallResult {
  let init: Record<string, unknown> | undefined;
  let result: Record<string, unknown> | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev["type"] === "system" && ev["subtype"] === "init") init = ev;
      if (ev["type"] === "result") result = ev;
    } catch {
      /* ignore partial lines */
    }
  }
  if (!init) return { ok: false, error: "no init event: isolation cannot be verified", isolation: { verified: false, detail: "init missing" } };
  const tools = Array.isArray(init["tools"]) ? (init["tools"] as unknown[]) : null;
  const mcp = Array.isArray(init["mcp_servers"]) ? (init["mcp_servers"] as unknown[]) : null;
  // Claude Code's own built-in plugins (path "builtin") ship with every
  // install and stay on under --safe-mode; they are part of stock Claude Code
  // and identical across arms. Anything user-installed fails closed.
  const plugins = (Array.isArray(init["plugins"]) ? (init["plugins"] as unknown[]) : []).filter(
    (p) => !(p && typeof p === "object" && (p as Record<string, unknown>)["path"] === "builtin")
  );
  const problems: string[] = [];
  if (tools === null) problems.push("tools list absent");
  else if (tools.length > 0) problems.push(`tools present: ${tools.slice(0, 5).join(",")}`);
  if (mcp === null) problems.push("mcp_servers list absent");
  else if (mcp.length > 0) problems.push(`${mcp.length} MCP server(s)`);
  if (plugins.length > 0) problems.push(`${plugins.length} non-built-in plugin(s)`);
  const isolation = { verified: problems.length === 0, detail: problems.join("; ") || "no tools, no MCP, built-in plugins only" };
  if (!isolation.verified) return { ok: false, error: `isolation failed: ${isolation.detail}`, isolation };
  if (!result) return { ok: false, error: "no result event", isolation };

  const usage = (result["usage"] ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const inTok = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
    .map((k) => num(usage[k]))
    .filter((v): v is number => v != null);
  const modelUsage = result["modelUsage"];
  const model = typeof init["model"] === "string" ? (init["model"] as string)
    : modelUsage && typeof modelUsage === "object" ? Object.keys(modelUsage)[0] : undefined;
  const out: CallResult = {
    ok: result["is_error"] !== true && result["subtype"] === "success",
    isolation,
  };
  if (typeof result["result"] === "string") out.text = result["result"] as string;
  const cost = num(result["total_cost_usd"]);
  if (cost != null) out.costUsd = cost;
  if (inTok.length) out.inputTokens = inTok.reduce((a, b) => a + b, 0);
  const o = num(usage["output_tokens"]);
  if (o != null) out.outputTokens = o;
  const api = num(result["duration_api_ms"]);
  if (api != null) out.apiMs = api;
  if (model) out.model = model;
  if (!out.ok) out.error = `CLI reported ${String(result["subtype"] ?? "error")}`;
  return out;
}

export const claudeRunner: ModelRunner = async (input, opts) => {
  const cwd = await mkdtemp(join(tmpdir(), "cadence-exp-")); // empty, not a repo
  const started = Date.now();
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      // argument array, no shell: nothing in the input is ever interpolated
      const child = spawn("claude", claudeArgs(opts), {
        cwd,
        env: { ...process.env, ...CHILD_ENV_OVERRIDES },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`timed out after ${opts.timeoutMs / 1000}s`));
      }, opts.timeoutMs);
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        // non-zero exits still carry a result event (e.g. budget exceeded)
        if (out.includes('"type":"result"') || code === 0) resolve(out);
        else reject(new Error(`claude exited ${code}: ${err.trim().slice(-300)}`));
      });
      child.stdin.end(input);
    });
    return { ...parseStream(stdout), durationMs: Date.now() - started };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), durationMs: Date.now() - started };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

/* ── run directory io ──────────────────────────────────────────────────── */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  await rename(tmp, path);
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

export interface RunSettings {
  runId: string;
  createdAt: string;
  runner: "fake" | "claude";
  seed: number;
  model: string;
  effort: string; // "default" when not set
  modeControls: boolean;
  maxCostUsd: number;
  maxCalls: number;
  provenance: Record<string, string>;
}

export interface CallRecord extends CallResult {
  inputSha: string;
  fixture: string;
  arms: ArmId[];
  order: number;
  at: string;
}

export interface AnonResponse {
  id: string; // opaque
  fixture: string;
  text: string;
}

export interface Mapping {
  // responseId → arms that produced it (one id per unique input)
  [responseId: string]: { arms: ArmId[]; inputSha: string; fixture: string };
}

export const paths = (run: string) => ({
  settings: join(run, "run.json"),
  responses: join(run, "responses.json"),
  ratings: join(run, "ratings.json"),
  lock: join(run, "lock.json"),
  report: join(run, "report.md"),
  sealed: join(run, "sealed"),
  inputs: join(run, "sealed", "inputs.json"),
  calls: join(run, "sealed", "calls.json"),
  mapping: join(run, "sealed", "mapping.json"),
  audit: join(run, "sealed", "audit.md"),
});

function gitRevision(): string {
  try {
    const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return dirty ? `${head}+dirty` : head;
  } catch {
    return "unknown";
  }
}

function policySourceSha(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return sha(readFileSync(join(here, "..", "work", "policy.js"), "utf-8")).slice(0, 12);
  } catch {
    return "unknown";
  }
}

export function provenance(cliVersion: string): Record<string, string> {
  return {
    revision: gitRevision(),
    cliVersion,
    node: process.version,
    fixturesSha: sha(JSON.stringify(FIXTURES)).slice(0, 12),
    instructionsSha: INSTRUCTIONS_SHA,
    policySha: policySourceSha(),
    policyConfig: JSON.stringify(DEFAULT_CONFIG),
  };
}

/** Audit manifest: every input, context block and policy trace. Sealed. */
export function renderAudit(plan: Plan, settings: RunSettings): string {
  const lines = [
    `# Audit manifest — ${settings.runId}`,
    "",
    "SEALED. Contains arm identities and context blocks. Opening it before you lock your ratings unblinds you.",
    "",
    `runner: ${settings.runner} · seed: ${settings.seed} · model: ${settings.model} · effort: ${settings.effort}`,
    ...Object.entries(settings.provenance).map(([k, v]) => `${k}: ${v}`),
    "",
    `inputs: ${plan.inputs.length} · unique calls: ${plan.calls.length} (identical inputs within a fixture are called once and reused) · pilot fixture: ${plan.pilotFixture}`,
    "",
  ];
  for (const f of FIXTURES) {
    const rows = plan.inputs.filter((i) => i.fixture === f.id);
    if (!rows.length) continue;
    lines.push(`## ${f.id}  (decisive evidence: ${f.hidden.decisive})`, "");
    for (const r of rows) {
      lines.push(`### ${r.arm}  input ${r.inputSha.slice(0, 12)}  render ${r.renderMs}ms`);
      lines.push("```", r.context || "(no context block)", "```");
      if (r.trace) for (const t of r.trace) lines.push(`- ${t.rule}: ${t.outcome} — ${t.reason}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

export interface RunDeps {
  runner: ModelRunner;
  log: (s: string) => void;
  now: () => Date;
}

export interface ExecuteOptions {
  run: string;
  settings: RunSettings;
  live: boolean;
  continueAfterPilot: boolean;
  perCallTimeoutMs?: number;
}

export interface ExecuteSummary {
  completed: number;
  reused: number;
  failed: number;
  spentUsd: number;
  stoppedBecause: string | null;
  pilotOnly: boolean;
}

/** Make calls in plan order, reusing successes with identical inputs, until
 * done, the pilot pause, the call cap, or the budget. Then (re)write the
 * anonymous responses. Errors are recorded and retried on the next run. */
export async function execute(opts: ExecuteOptions, plan: Plan, deps: RunDeps): Promise<ExecuteSummary> {
  const p = paths(opts.run);
  const calls = await readJson<CallRecord[]>(p.calls, []);
  const done = new Map(calls.filter((c) => c.ok).map((c) => [callKey(c.fixture, c.inputSha), c]));
  const s = opts.settings;
  let spent = calls.reduce((a, c) => a + (c.costUsd ?? 0), 0);
  let made = calls.length;
  const summary: ExecuteSummary = { completed: 0, reused: 0, failed: 0, spentUsd: spent, stoppedBecause: null, pilotOnly: false };

  const pilotDone = plan.calls.filter((c) => c.fixture === plan.pilotFixture).every((c) => done.has(callKey(c.fixture, c.inputSha)));
  const queue = pilotDone || !opts.live ? plan.calls : plan.calls.filter((c) => c.fixture === plan.pilotFixture);
  if (opts.live && pilotDone && !opts.continueAfterPilot) {
    summary.stoppedBecause = "pilot already complete — review it, then re-run with --continue";
    summary.pilotOnly = true;
    await writeResponses(opts.run, plan, s.seed);
    return summary;
  }

  for (const [n, call] of queue.entries()) {
    if (done.has(callKey(call.fixture, call.inputSha))) {
      summary.reused++;
      continue;
    }
    if (made >= s.maxCalls) {
      summary.stoppedBecause = `call cap reached (${s.maxCalls})`;
      break;
    }
    const remaining = s.maxCostUsd - spent;
    if (opts.live && remaining <= 0) {
      summary.stoppedBecause = `budget exhausted ($${spent.toFixed(4)} of $${s.maxCostUsd})`;
      break;
    }
    const input = plan.inputs.find((i) => i.inputSha === call.inputSha)!;
    deps.log(`  call ${made + 1}: ${call.fixture} [${call.arms.length} arm${call.arms.length > 1 ? "s" : ""}] …`);
    const res = await deps.runner(input.text, {
      model: s.model,
      ...(s.effort !== "default" ? { effort: s.effort } : {}),
      budgetUsd: Math.min(remaining, s.maxCostUsd),
      timeoutMs: opts.perCallTimeoutMs ?? 300_000,
    });
    made++;
    const rec: CallRecord = { ...res, inputSha: call.inputSha, fixture: call.fixture, arms: call.arms, order: n, at: deps.now().toISOString() };
    calls.push(rec);
    await writeJson(p.calls, calls);
    spent += res.costUsd ?? 0;
    summary.spentUsd = spent;
    if (res.ok) {
      done.set(callKey(call.fixture, call.inputSha), rec);
      summary.completed++;
    } else {
      summary.failed++;
      deps.log(`    failed: ${res.error ?? "unknown error"}`);
      if (res.isolation && !res.isolation.verified) {
        summary.stoppedBecause = `isolation could not be verified (${res.isolation.detail}) — failing closed`;
        break;
      }
    }
    if (opts.live && res.costUsd == null) {
      summary.stoppedBecause = "the CLI did not report cost, so the budget cannot be enforced — stopping";
      break;
    }
  }
  if (!summary.stoppedBecause && opts.live && !pilotDone) {
    summary.pilotOnly = true;
    summary.stoppedBecause = "pilot complete — review `cadence experiment status`, then re-run with --continue";
  }
  await writeResponses(opts.run, plan, s.seed);
  return summary;
}

/** Anonymous responses + sealed mapping, from successful calls only. One
 * displayed response per unique input; ids are random-looking but stable. */
export async function writeResponses(run: string, plan: Plan, seed: number): Promise<AnonResponse[]> {
  const p = paths(run);
  const calls = await readJson<CallRecord[]>(p.calls, []);
  const ok = new Map(calls.filter((c) => c.ok && c.text != null).map((c) => [callKey(c.fixture, c.inputSha), c]));
  const responses: AnonResponse[] = [];
  const mapping: Mapping = {};
  for (const call of plan.calls) {
    const rec = ok.get(callKey(call.fixture, call.inputSha));
    if (!rec) continue;
    const id = "r-" + sha(`${seed}:resp:${callKey(call.fixture, call.inputSha)}`).slice(0, 10);
    responses.push({ id, fixture: call.fixture, text: rec.text! });
    mapping[id] = { arms: call.arms, inputSha: call.inputSha, fixture: call.fixture };
  }
  // stored sorted by id: file order carries no arm or call-order information
  responses.sort((a, b) => a.id.localeCompare(b.id));
  await writeJson(p.responses, responses);
  await writeJson(p.mapping, mapping);
  return responses;
}

export function defaultRunDir(base: string, runId: string): string {
  return join(base, "experiment-runs", runId);
}

export function runExists(run: string): boolean {
  return existsSync(paths(run).settings);
}
