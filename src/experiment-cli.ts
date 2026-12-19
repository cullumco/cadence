/* ─────────────────────────────────────────────────────────────────────────
 * `cadence experiment` — the blind four-arm comparison.
 *
 *   cadence experiment dry-run                 48 inputs + sealed audit, no calls
 *   cadence experiment plan --seed 7           planned calls (counts only)
 *   cadence experiment run --fake --seed 7     full path, offline fake runner
 *   cadence experiment run --live --model <id> --seed 7 --max-cost-usd 5 --max-calls 60
 *   cadence experiment status                  call metadata only (no text, no arms)
 *   cadence experiment rate                    blind scoring, resumable
 *   cadence experiment lock                    freeze scores
 *   cadence experiment reveal                  unblind + report (after lock)
 *
 * Offline by default. Nothing here touches ~/.claude or ~/.cadence.
 * ───────────────────────────────────────────────────────────────────────── */
import { execFileSync } from "node:child_process";
import { readdirSync, existsSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  buildPlan, execute, fakeRunner, claudeRunner, missingFlags, provenance, renderAudit,
  paths, readJson, writeJson, writeResponses, runExists,
  type RunSettings, type CallRecord, type AnonResponse, type Mapping, type ModelRunner,
} from "./experiment/runner.js";
import { rateInteractive, emptyRatings, ratingsSha, presentationOrder, type Ratings } from "./experiment/rating.js";
import { renderReport } from "./experiment/report.js";
import { FIXTURES } from "./experiment/fixtures.js";
import type { ArmInput } from "./experiment/arms.js";

const USAGE = `  usage: cadence experiment <command> [options]

  commands
    dry-run [--seed N] [--mode-controls]      render every input + sealed audit; no calls, no credentials
    plan --seed N [--mode-controls]           show planned calls (per-fixture counts)
    run --fake [--seed N]                     whole pipeline with the offline fake runner
    run --live --model <id> --seed N --max-cost-usd X --max-calls N [--effort E] [--mode-controls]
                                              first invocation runs the pilot fixture only (≤ 5 calls)
    run --live --continue [--run <dir>]       after reviewing the pilot, run the rest within budget
    status [--run <dir>]                      call metadata only: no response text, no arms
    rate [--run <dir>]                        blind scoring (resumable; q to stop)
    lock [--run <dir>]                        freeze scores; required before reveal
    reveal [--run <dir>]                      unblind and write report.md
    list                                      runs in ./experiment-runs

  Runs live in ./experiment-runs/<id>/ (gitignored). Do not open <run>/sealed/ before you lock.`;

interface Args {
  cmd: string;
  flags: Record<string, string | true>;
}

export function parseArgs(argv: string[]): Args {
  const [cmd = "help", ...rest] = argv;
  const flags: Record<string, string | true> = {};
  const valued = new Set(["--seed", "--model", "--max-cost-usd", "--max-calls", "--effort", "--run", "--dir"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (valued.has(a)) {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      flags[a.slice(2)] = v;
      i++;
    } else if (a.startsWith("--")) flags[a.slice(2)] = true;
    else throw new Error(`unexpected argument "${a}"`);
  }
  return { cmd, flags };
}

export interface ExperimentDeps {
  cwd: string;
  out: (s: string) => void;
  err: (s: string) => void;
  ask: (q: string) => Promise<string>;
  runners: { fake: ModelRunner; claude: ModelRunner };
  claudeHelp: () => string; // throws when the CLI is missing
  claudeVersion: () => string;
  now: () => Date;
}

const num = (v: string | true | undefined, name: string): number => {
  const n = typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
  return n;
};

function baseDir(deps: ExperimentDeps, flags: Args["flags"]): string {
  return join(typeof flags["dir"] === "string" ? flags["dir"] : deps.cwd, "experiment-runs");
}

function latestRun(base: string): string | null {
  if (!existsSync(base)) return null;
  const runs = readdirSync(base)
    .map((n) => join(base, n))
    .filter((p) => existsSync(join(p, "run.json")))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs || a.localeCompare(b));
  return runs.at(-1) ?? null;
}

function resolveRun(deps: ExperimentDeps, flags: Args["flags"]): string {
  const r = typeof flags["run"] === "string" ? flags["run"] : latestRun(baseDir(deps, flags));
  if (!r || !runExists(r)) throw new Error("no run found — start one with `cadence experiment run --fake` or `run --live …`");
  return r;
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
}

export async function runExperiment(argv: string[], deps: ExperimentDeps): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    deps.err(`  ${(e as Error).message}\n\n${USAGE}\n`);
    return 1;
  }
  const { cmd, flags } = args;
  try {
    switch (cmd) {
      case "dry-run": return await dryRun(deps, flags);
      case "plan": return planCmd(deps, flags);
      case "run": return await runCmd(deps, flags);
      case "status": return await statusCmd(deps, flags);
      case "rate": return await rateCmd(deps, flags);
      case "lock": return await lockCmd(deps, flags);
      case "reveal":
      case "report": return await revealCmd(deps, flags);
      case "list": {
        const base = baseDir(deps, flags);
        const runs = existsSync(base) ? readdirSync(base).filter((n) => existsSync(join(base, n, "run.json"))) : [];
        deps.out(runs.length ? runs.map((r) => `  ${r}`).join("\n") + "\n" : "  (no runs yet)\n");
        return 0;
      }
      default:
        deps.out(USAGE + "\n");
        return cmd === "help" || cmd === "--help" ? 0 : 1;
    }
  } catch (e) {
    deps.err(`  experiment: ${(e as Error).message}\n`);
    return 1;
  }
}

async function dryRun(deps: ExperimentDeps, flags: Args["flags"]): Promise<number> {
  const seed = flags["seed"] != null ? num(flags["seed"], "seed") : 1;
  const modeControls = flags["mode-controls"] === true;
  const plan = buildPlan(seed, modeControls);
  const runId = `dry-${stamp(deps.now())}-s${seed}`;
  const run = join(baseDir(deps, flags), runId);
  const settings: RunSettings = {
    runId, createdAt: deps.now().toISOString(), runner: "fake", seed, model: "(none)", effort: "default",
    modeControls, maxCostUsd: 0, maxCalls: 0, provenance: provenance("not checked (dry run)"),
  };
  const p = paths(run);
  await writeJson(p.inputs, plan.inputs);
  await writeFile(p.audit, renderAudit(plan, settings), { encoding: "utf-8", mode: 0o600 });
  await writeJson(join(run, "dry-run.json"), { ...settings, note: "dry run: inputs rendered, no model calls" });
  const withContext = (arm: string) => plan.inputs.filter((i) => i.arm === arm && i.context).length;
  deps.out(
    [
      `  dry run: ${plan.inputs.length} inputs (${FIXTURES.length} fixtures × ${modeControls ? "4 arms + 2 mode controls" : "4 arms"})`,
      `  unique model inputs: ${plan.calls.length} (byte-identical inputs within a fixture are called once and reused)`,
      `  context blocks: C ${withContext("C")}/${FIXTURES.length} · D ${withContext("D")}/${FIXTURES.length} (D is silent when evidence is thin)`,
      `  no credentials read, no probes, no network, no paid calls`,
      `  sealed audit: ${p.audit}`,
      `  (opening the audit shows every context block — read it before rating only if you accept being partly unblinded)`,
      "",
    ].join("\n")
  );
  return 0;
}

function planCmd(deps: ExperimentDeps, flags: Args["flags"]): number {
  const seed = num(flags["seed"], "seed");
  const plan = buildPlan(seed, flags["mode-controls"] === true);
  const per = new Map<string, number>();
  for (const c of plan.calls) per.set(c.fixture, (per.get(c.fixture) ?? 0) + 1);
  const lines = [`  planned: ${plan.inputs.length} arm inputs → ${plan.calls.length} model calls (seed ${seed})`, `  pilot fixture (first, then pause): ${plan.pilotFixture}`, ""];
  let n = 0;
  const seen = new Set<string>();
  for (const c of plan.calls) {
    if (seen.has(c.fixture)) continue;
    seen.add(c.fixture);
    n += per.get(c.fixture)!;
    lines.push(`  ${c.fixture.padEnd(12)} ${per.get(c.fixture)} call(s)   cumulative ${n}`);
  }
  deps.out(lines.join("\n") + "\n");
  return 0;
}

async function runCmd(deps: ExperimentDeps, flags: Args["flags"]): Promise<number> {
  const live = flags["live"] === true;
  const fake = flags["fake"] === true;
  if (live === fake) throw new Error("choose exactly one of --fake (offline) or --live (paid calls)");

  let run: string;
  let settings: RunSettings;
  if (flags["continue"] === true || typeof flags["run"] === "string") {
    run = resolveRun(deps, flags);
    settings = await readJson<RunSettings>(paths(run).settings, null as unknown as RunSettings);
    if ((settings.runner === "claude") !== live) throw new Error(`run ${settings.runId} used the ${settings.runner} runner`);
  } else {
    const seed = num(flags["seed"] ?? (fake ? "1" : undefined), "seed");
    let model = "fake";
    let maxCostUsd = 0;
    let maxCalls = 1000;
    let cliVersion = "n/a (fake runner)";
    if (live) {
      if (typeof flags["model"] !== "string") throw new Error("--live needs --model <id> (a pinned model id)");
      model = flags["model"];
      maxCostUsd = num(flags["max-cost-usd"], "max-cost-usd");
      maxCalls = num(flags["max-calls"], "max-calls");
      if (maxCostUsd <= 0 || maxCalls <= 0) throw new Error("--max-cost-usd and --max-calls must be positive");
      let help: string;
      try {
        help = deps.claudeHelp();
        cliVersion = deps.claudeVersion();
      } catch {
        throw new Error("`claude` CLI not found — install Claude Code to run live");
      }
      const missing = missingFlags(help);
      if (missing.length) throw new Error(`isolation cannot be established: this claude lacks ${missing.join(", ")} — refusing to run`);
    }
    const runId = `${stamp(deps.now())}-${live ? "live" : "fake"}-s${seed}`;
    run = join(baseDir(deps, flags), runId);
    settings = {
      runId, createdAt: deps.now().toISOString(), runner: live ? "claude" : "fake", seed, model,
      effort: typeof flags["effort"] === "string" ? flags["effort"] : "default",
      modeControls: flags["mode-controls"] === true, maxCostUsd, maxCalls, provenance: provenance(cliVersion),
    };
    await writeJson(paths(run).settings, settings);
  }

  const plan = buildPlan(settings.seed, settings.modeControls);
  await writeJson(paths(run).inputs, plan.inputs);
  await writeFile(paths(run).audit, renderAudit(plan, settings), { encoding: "utf-8", mode: 0o600 });

  deps.out(`  run ${settings.runId}: ${plan.calls.length} unique calls planned (${plan.inputs.length} arm inputs), runner ${settings.runner}\n`);
  if (live) {
    deps.out(`  model ${settings.model} · effort ${settings.effort} · ceiling $${settings.maxCostUsd} · cap ${settings.maxCalls} calls\n`);
    deps.out("  budget: each call gets --max-budget-usd = remaining budget; the CLI stops after the turn that crosses it,\n  so the worst case overshoot is one response. A call that reports no cost stops the run.\n");
  }
  const summary = await execute(
    { run, settings, live, continueAfterPilot: flags["continue"] === true },
    plan,
    { runner: live ? deps.runners.claude : deps.runners.fake, log: (s) => deps.err(s + "\n"), now: deps.now }
  );
  deps.out(
    `  completed ${summary.completed} · reused ${summary.reused} · failed ${summary.failed} · spent $${summary.spentUsd.toFixed(4)}\n` +
      (summary.stoppedBecause ? `  stopped: ${summary.stoppedBecause}\n` : "  all planned calls done — next: cadence experiment rate\n") +
      `  run dir: ${run}\n`
  );
  return summary.failed > 0 && summary.completed === 0 && summary.reused === 0 ? 1 : 0;
}

async function statusCmd(deps: ExperimentDeps, flags: Args["flags"]): Promise<number> {
  const run = resolveRun(deps, flags);
  const p = paths(run);
  const s = await readJson<RunSettings>(p.settings, null as unknown as RunSettings);
  const calls = await readJson<CallRecord[]>(p.calls, []);
  const responses = await readJson<AnonResponse[]>(p.responses, []);
  const ratings = await readJson<Ratings>(p.ratings, emptyRatings());
  const lines = [
    `  run ${s.runId} · runner ${s.runner} · model ${s.model} · effort ${s.effort} · seed ${s.seed}`,
    `  ${Object.entries(s.provenance).map(([k, v]) => `${k}=${v}`).join(" ")}`,
    `  calls ${calls.length} · ok ${calls.filter((c) => c.ok).length} · spent $${calls.reduce((a, c) => a + (c.costUsd ?? 0), 0).toFixed(4)} of $${s.maxCostUsd}`,
    "",
    "  #   fixture       ok   in-tok  out-tok  cost      model-ms  isolation",
  ];
  calls.forEach((c, i) => {
    lines.push(
      `  ${String(i + 1).padEnd(3)} ${c.fixture.padEnd(13)} ${c.ok ? "yes" : "NO "}  ${String(c.inputTokens ?? "?").padStart(6)}  ${String(c.outputTokens ?? "?").padStart(7)}  ${c.costUsd != null ? "$" + c.costUsd.toFixed(4) : "unknown "}  ${String(c.apiMs ?? "?").padStart(8)}  ${c.isolation?.verified ? "verified" : c.isolation ? "FAILED: " + c.isolation.detail : "unknown"}${c.ok ? "" : "  " + (c.error ?? "")}`
    );
  });
  lines.push("", `  responses ready to rate: ${responses.length} · rated: ${Object.keys(ratings.responses).length} · locked: ${existsSync(p.lock) ? "yes" : "no"}`);
  deps.out(lines.join("\n") + "\n");
  return 0;
}

async function rateCmd(deps: ExperimentDeps, flags: Args["flags"]): Promise<number> {
  const run = resolveRun(deps, flags);
  const p = paths(run);
  if (existsSync(p.lock)) throw new Error("ratings are locked — run `cadence experiment reveal`");
  const s = await readJson<RunSettings>(p.settings, null as unknown as RunSettings);
  const responses = await readJson<AnonResponse[]>(p.responses, []);
  if (!responses.length) throw new Error("no responses to rate yet");
  const ratings = await readJson<Ratings>(p.ratings, emptyRatings());
  if (s.runner === "fake") deps.out("\n  NOTE: fake-runner run — these responses are placeholders, not model output.\n");
  deps.out(
    "\n  Score each response's NEXT MOVE: 0 wrong · 1 usable with correction · 2 useful as given.\n" +
      "  Then mark flags. Ties are fine. Anything you notice that hints at the configuration: say so at the end of the case.\n"
  );
  const finished = await rateInteractive(responses, s.seed, ratings, {
    ask: deps.ask,
    print: (t) => deps.out(t + "\n"),
    save: (r) => writeJson(p.ratings, r),
  });
  const total = presentationOrder(responses, s.seed).reduce((a, c) => a + c.responses.length, 0);
  const rated = Object.keys(ratings.responses).length;
  deps.out(`\n  rated ${rated}/${total}. ${finished && rated === total ? "Next: cadence experiment lock" : "Resume any time with: cadence experiment rate"}\n`);
  return 0;
}

async function lockCmd(deps: ExperimentDeps, flags: Args["flags"]): Promise<number> {
  const run = resolveRun(deps, flags);
  const p = paths(run);
  if (existsSync(p.lock)) {
    deps.out("  already locked\n");
    return 0;
  }
  const ratings = await readJson<Ratings>(p.ratings, emptyRatings());
  const responses = await readJson<AnonResponse[]>(p.responses, []);
  const rated = Object.keys(ratings.responses).length;
  if (rated === 0) throw new Error("nothing rated yet");
  await writeJson(p.lock, { lockedAt: deps.now().toISOString(), ratingsSha: ratingsSha(ratings), rated, responses: responses.length });
  deps.out(`  locked ${rated}/${responses.length} ratings${rated < responses.length ? " (unrated responses will be reported as missing)" : ""}. Next: cadence experiment reveal\n`);
  return 0;
}

async function revealCmd(deps: ExperimentDeps, flags: Args["flags"]): Promise<number> {
  const run = resolveRun(deps, flags);
  const p = paths(run);
  if (!existsSync(p.lock)) throw new Error("lock your ratings first: cadence experiment lock");
  const lock = await readJson<{ ratingsSha: string }>(p.lock, { ratingsSha: "" });
  const ratings = await readJson<Ratings>(p.ratings, emptyRatings());
  if (ratingsSha(ratings) !== lock.ratingsSha) throw new Error("ratings.json changed after lock — refusing to reveal");
  const settings = await readJson<RunSettings>(p.settings, null as unknown as RunSettings);
  const plan = buildPlan(settings.seed, settings.modeControls);
  await writeResponses(run, plan, settings.seed); // idempotent; guarantees mapping exists
  const report = renderReport({
    settings,
    responses: await readJson<AnonResponse[]>(p.responses, []),
    mapping: await readJson<Mapping>(p.mapping, {}),
    ratings,
    calls: await readJson<CallRecord[]>(p.calls, []),
    inputs: await readJson<ArmInput[]>(p.inputs, plan.inputs),
  });
  await writeFile(p.report, report, { encoding: "utf-8", mode: 0o600 });
  deps.out(report + `\n  written to ${p.report}\n`);
  return 0;
}

export async function cmdExperiment(argv: string[]): Promise<void> {
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const lines: string[] = [];
  let lineWaiter: ((s: string) => void) | null = null;
  let piped: ReturnType<typeof createInterface> | null = null;
  const ask = async (q: string): Promise<string> => {
    if (rl) return rl.question(q);
    // piped stdin (scripted ratings): read line by line
    process.stdout.write(q);
    if (!piped) {
      piped = createInterface({ input: process.stdin });
      piped.on("line", (l) => (lineWaiter ? (lineWaiter(l), (lineWaiter = null)) : lines.push(l)));
      piped.on("close", () => lineWaiter?.("q"));
    }
    const next = lines.shift();
    if (next !== undefined) return next;
    return new Promise((resolve) => (lineWaiter = resolve));
  };
  const code = await runExperiment(argv, {
    cwd: process.cwd(),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    ask,
    runners: { fake: fakeRunner, claude: claudeRunner },
    claudeHelp: () => execFileSync("claude", ["--help"], { encoding: "utf-8" }),
    claudeVersion: () => execFileSync("claude", ["--version"], { encoding: "utf-8" }).trim(),
    now: () => new Date(),
  });
  rl?.close();
  (piped as ReturnType<typeof createInterface> | null)?.close();
  process.exit(code);
}
