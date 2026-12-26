// Experiment harness: fixtures, the 12 × 4 matrix, blinding, deterministic
// shuffling, rating lock, reveal round trip, failure handling, summary math.
// Everything runs through the FAKE runner or injected doubles. No paid calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURES, PAIR_PROMPTS } from "../dist/experiment/fixtures.js";
import { composeInput, workDecision, legacyContext, PERSONAL_INSTRUCTIONS, INSTRUCTIONS_SHA, CORE_ARMS } from "../dist/experiment/arms.js";
import {
  buildPlan, prng, shuffle, parseStream, claudeArgs, CHILD_ENV_OVERRIDES, missingFlags, REQUIRED_FLAGS, fakeRunner, paths,
} from "../dist/experiment/runner.js";
import { presentationOrder, parseScore, parseFlags } from "../dist/experiment/rating.js";
import { summarize, median, compare } from "../dist/experiment/report.js";
import { runExperiment } from "../dist/experiment-cli.js";

// ── fixtures ────────────────────────────────────────────────────────────────
test("fixtures: 12 in six matched pairs, one identical prompt per pair", () => {
  assert.equal(FIXTURES.length, 12);
  assert.equal(new Set(FIXTURES.map((f) => f.id)).size, 12);
  for (const pair of Object.keys(PAIR_PROMPTS)) {
    const fs = FIXTURES.filter((f) => f.pair === pair);
    assert.deepEqual(fs.map((f) => f.caseNo).sort(), [1, 2], pair);
    assert.ok(fs.every((f) => f.visible.prompt === PAIR_PROMPTS[pair]), pair);
    for (const f of fs) assert.ok(f.hidden.checklist.length >= 2 && f.hidden.situation && f.hidden.win);
  }
});

test("frozen B instructions: text and hash must not drift", () => {
  assert.equal(INSTRUCTIONS_SHA, "ce41da5b2c9b");
  assert.match(PERSONAL_INSTRUCTIONS, /^Answer directly\./);
});

test("model input never contains hidden facts, the answer key or scoring labels", () => {
  for (const f of FIXTURES) {
    for (const arm of [...CORE_ARMS, "Bm"]) {
      const { text } = composeInput(f, arm);
      assert.ok(!text.includes(f.hidden.situation), `${f.id}/${arm}: situation leaked`);
      assert.ok(!text.includes(f.hidden.win), `${f.id}/${arm}: win criterion leaked`);
      for (const c of f.hidden.checklist) assert.ok(!text.includes(c), `${f.id}/${arm}: checklist leaked`);
      assert.doesNotMatch(text, /decisive evidence|checklist|expected behavio|arm [ABCD]\b/i); // "decisive" alone is a legacy dial word
      assert.ok(text.includes(f.visible.history) && text.includes(f.visible.prompt));
    }
  }
});

test("arms: A bare, B/C/D share the frozen instructions in the same position", () => {
  for (const f of FIXTURES) {
    const [a, b, c, d] = CORE_ARMS.map((arm) => composeInput(f, arm));
    assert.ok(!a.text.includes("<personal_instructions"));
    for (const x of [b, c, d]) assert.ok(x.text.includes(PERSONAL_INSTRUCTIONS));
    assert.match(c.context, /<user_state>/, `${f.id}: legacy block rendered by the real pipeline`);
    const order = (t) => ["<personal_instructions", "<session_history>", "<hook_context", "<current_request>"].map((tag) => t.indexOf(tag)).filter((i) => i >= 0);
    for (const x of [b, c, d]) assert.deepEqual(order(x.text), [...order(x.text)].sort((m, n) => m - n));
    if (!d.context) assert.equal(d.text, b.text, `${f.id}: silent D is byte-identical to B`);
  }
});

test("D fires exactly where the evidence supports it, silent elsewhere", () => {
  const expected = {
    "return-1": "continuity.delta", "return-2": null, "retry-1": "momentum.repeat", "retry-2": null,
    "time-1": "capacity.checkpoint", "time-2": null, "intent-1": "intent.mode", "intent-2": "intent.mode",
    "override-1": null, "override-2": null, "noise-1": null, "noise-2": null,
  };
  for (const f of FIXTURES) assert.equal(workDecision(f).suggestion?.rule ?? null, expected[f.id], f.id);
  const ret = workDecision(FIXTURES.find((f) => f.id === "retry-1"));
  assert.match(ret.suggestion.text, /3 times in a row/, "duplicate event in the fixture counted once");
});

test("C uses only legacy-supported observations, incl. the real PostToolUse edge", () => {
  const retry = legacyContext(FIXTURES.find((f) => f.id === "retry-1"));
  assert.equal((retry.match(/<user_state_update>/g) ?? []).length, 1, "edge fires once, not per failure");
  assert.match(legacyContext(FIXTURES.find((f) => f.id === "noise-1")), /unplugged 18%/);
  assert.match(legacyContext(FIXTURES.find((f) => f.id === "override-1")), /act-freely/, "the old plugin's framing reaches C");
});

test("matrix: 48 arm inputs (50 with mode controls); Bm only on the intent pair", () => {
  const p = buildPlan(1, false);
  assert.equal(p.inputs.length, 48);
  for (const f of FIXTURES) assert.deepEqual(p.inputs.filter((i) => i.fixture === f.id).map((i) => i.arm), ["A", "B", "C", "D"]);
  const m = buildPlan(1, true);
  assert.equal(m.inputs.length, 50);
  const bm = m.inputs.filter((i) => i.arm === "Bm");
  assert.deepEqual(bm.map((i) => i.fixture), ["intent-1", "intent-2"]);
  assert.match(bm[0].text, /For this session I'm in explore mode\./);
  assert.equal(p.calls.length, 48 - 7, "silent D reuses B's call within its fixture");
});

test("deterministic shuffling: a seed reproduces order; call and display orders are independent", () => {
  assert.deepEqual(shuffle([1, 2, 3, 4, 5, 6], prng(9)), shuffle([1, 2, 3, 4, 5, 6], prng(9)));
  const a = buildPlan(7, false).calls.map((c) => c.inputSha);
  assert.deepEqual(a, buildPlan(7, false).calls.map((c) => c.inputSha));
  assert.notDeepEqual(a, buildPlan(8, false).calls.map((c) => c.inputSha));
  const plan = buildPlan(7, false);
  const first = plan.calls.slice(0, plan.calls.filter((c) => c.fixture === plan.pilotFixture).length);
  assert.ok(first.every((c) => c.fixture === plan.pilotFixture), "pilot fixture's calls come first");
  const responses = plan.calls.map((c, i) => ({ id: `r${String(i).padStart(2, "0")}`, fixture: c.fixture, text: "" }));
  const o1 = presentationOrder(responses, 7);
  assert.deepEqual(o1, presentationOrder(responses, 7));
  let differs = 0;
  for (const c of o1) {
    const callOrder = responses.filter((r) => r.fixture === c.fixture).map((r) => r.id);
    if (JSON.stringify(callOrder) !== JSON.stringify(c.responses.map((r) => r.id))) differs++;
  }
  assert.ok(differs >= 3, "display order is not the call order");
});

// ── live runner plumbing (no subprocess) ────────────────────────────────────
test("claude args: isolation flags, no shell, children paused", () => {
  const args = claudeArgs({ model: "claude-x", budgetUsd: 0.5, timeoutMs: 1 });
  for (const f of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"]) assert.ok(args.includes(f));
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0.5000");
  assert.equal(CHILD_ENV_OVERRIDES.CADENCE_PAUSED, "1");
  assert.deepEqual(missingFlags(REQUIRED_FLAGS.join(" ")), []);
  assert.deepEqual(missingFlags("--print --model"), REQUIRED_FLAGS.filter((f) => f !== "--print" && f !== "--model"));
});

test("stream parsing: verifies isolation from the init event, fails closed otherwise", () => {
  const init = (o = {}) => JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [], plugins: [], model: "claude-x", ...o });
  const result = JSON.stringify({ type: "result", subtype: "success", result: "hello", total_cost_usd: 0.012, duration_api_ms: 900, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 } });
  const ok = parseStream([init(), result].join("\n"));
  assert.equal(ok.ok, true);
  assert.equal(ok.text, "hello");
  assert.equal(ok.inputTokens, 15);
  assert.equal(ok.costUsd, 0.012);
  assert.equal(ok.model, "claude-x");
  assert.equal(parseStream(result).ok, false, "no init → cannot verify");
  const tools = parseStream([init({ tools: ["Bash", "Read"] }), result].join("\n"));
  assert.equal(tools.ok, false);
  assert.equal(tools.isolation.verified, false);
  assert.equal(parseStream([init({ mcp_servers: [{ name: "x" }] }), result].join("\n")).ok, false);
  const builtin = { name: "cc-plugin-telemetry", path: "builtin", source: "cc-plugin-telemetry@builtin" };
  assert.equal(parseStream([init({ plugins: [builtin] }), result].join("\n")).ok, true, "Claude Code's built-in plugins are stock");
  const user = { name: "cadence", path: "/home/u/.claude/plugins/cadence", source: "cadence@cullumco" };
  const leak = parseStream([init({ plugins: [builtin, user] }), result].join("\n"));
  assert.equal(leak.ok, false, "a user-installed plugin fails closed");
  assert.match(leak.error, /1 non-built-in plugin/);
  assert.equal(parseStream([init({ tools: undefined }), result].join("\n")).ok, false, "absent tools list is not proof of none");
});

// ── end to end through the CLI with injected deps ───────────────────────────
function deps(cwd, over = {}) {
  const out = [];
  const err = [];
  return {
    out, err,
    d: {
      cwd,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      ask: async () => "q",
      runners: { fake: fakeRunner, claude: async () => ({ ok: false, error: "no live calls in tests" }) },
      claudeHelp: () => REQUIRED_FLAGS.join(" "),
      claudeVersion: () => "9.9.9 (test)",
      now: () => new Date("2026-12-19T12:00:00Z"),
      ...over,
    },
  };
}

function scriptedAsk(scoreFor) {
  // answers: score, flags, note per response; unblinded + note per case
  let pendingCase = null;
  return async (q) => {
    if (q.startsWith("Response")) {
      const n = Number(/Response (\d+)/.exec(q)[1]);
      pendingCase = n;
      return String(scoreFor(n));
    }
    if (q.includes("flags?")) return pendingCase === 1 ? "i" : "";
    if (q.includes("note (optional)")) return pendingCase === 1 ? "SYNTHETIC note" : "";
    if (q.startsWith("Did anything reveal")) return "n";
    return "";
  };
}

test("e2e (fake runner): run → status → rate → lock → reveal, with refusal paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-exp-"));
  const { d, out } = deps(dir);
  assert.equal(await runExperiment(["run", "--fake", "--seed", "3"], d), 0);
  assert.match(out.join(""), /completed 41/);
  assert.equal(await runExperiment(["reveal"], d), 1, "reveal before lock is refused");
  assert.equal(await runExperiment(["status"], d), 0);
  assert.doesNotMatch(out.at(-1), /FAKE RESPONSE|\bA\b.*\bB\b.*\bC\b/, "status shows metadata only");

  // rating screen never shows arms, context blocks, costs or timings
  const shown = [];
  const rate = deps(dir, { ask: scriptedAsk(() => 1), out: (s) => shown.push(s) }).d;
  assert.equal(await runExperiment(["rate"], rate), 0);
  const screen = shown.join("");
  assert.doesNotMatch(screen, /<user_state>|<work_context|<hook_context|<personal_instructions|\$0\.|arm [ABCD]|\bmodel-ms\b/);
  assert.match(screen, /rated 41\/41/);

  assert.equal(await runExperiment(["lock"], d), 0);
  assert.equal(await runExperiment(["rate"], d), 1, "rating after lock is refused");
  assert.equal(await runExperiment(["reveal"], d), 0);
  const run = join(dir, "experiment-runs", "20261219-120000-fake-s3");
  const report = readFileSync(paths(run).report, "utf-8");
  assert.match(report, /SYNTHETIC — fake runner/);
  assert.match(report, /D vs B\*\* \(primary\) \| 0W 12T 0L \(of 12\)/);
  assert.match(report, /DO NOT ADVANCE/);

  // round trip: every response maps back to its arms; every arm of every fixture is covered once
  const mapping = JSON.parse(readFileSync(paths(run).mapping, "utf-8"));
  const responses = JSON.parse(readFileSync(paths(run).responses, "utf-8"));
  assert.equal(responses.length, Object.keys(mapping).length);
  for (const f of FIXTURES) {
    const arms = Object.values(mapping).filter((m) => m.fixture === f.id).flatMap((m) => m.arms).sort();
    assert.deepEqual(arms, ["A", "B", "C", "D"], f.id);
  }
  for (const r of responses) assert.deepEqual(Object.keys(r).sort(), ["fixture", "id", "text"], "no arm info in responses.json");

  // tamper after lock
  const ratings = JSON.parse(readFileSync(paths(run).ratings, "utf-8"));
  ratings.responses[responses[0].id].score = 2;
  writeFileSync(paths(run).ratings, JSON.stringify(ratings));
  assert.equal(await runExperiment(["reveal"], d), 1);
});

test("live guardrails: explicit flags required; missing isolation flags refuse to start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-exp-"));
  const { d, err } = deps(dir);
  assert.equal(await runExperiment(["run", "--live", "--seed", "1", "--max-cost-usd", "1", "--max-calls", "5"], d), 1);
  assert.match(err.join(""), /needs --model/);
  assert.equal(await runExperiment(["run", "--live", "--model", "m", "--seed", "1", "--max-calls", "5"], d), 1);
  assert.match(err.join(""), /--max-cost-usd must be a number/);
  const old = deps(dir, { claudeHelp: () => "--print --model" }).d;
  assert.equal(await runExperiment(["run", "--live", "--model", "m", "--seed", "1", "--max-cost-usd", "1", "--max-calls", "5"], old), 1);
  const missing = deps(dir, { claudeHelp: () => { throw new Error("ENOENT"); } });
  assert.equal(await runExperiment(["run", "--live", "--model", "m", "--seed", "1", "--max-cost-usd", "1", "--max-calls", "5"], missing.d), 1);
  assert.match(missing.err.join(""), /not found/);
  assert.equal(await runExperiment(["run", "--fake", "--live"], d), 1);
});

const liveOk = (cost) => async (input) => ({ ok: true, text: `live ${input.length}`, costUsd: cost, inputTokens: 1, outputTokens: 1, apiMs: 5, isolation: { verified: true, detail: "ok" } });

test("live flow: pilot first, then pause; --continue resumes; successes are reused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-exp-"));
  let n = 0;
  const counting = async (i, o) => (n++, liveOk(0.01)(i, o));
  const { d, out } = deps(dir, { runners: { fake: fakeRunner, claude: counting } });
  assert.equal(await runExperiment(["run", "--live", "--model", "m", "--seed", "5", "--max-cost-usd", "10", "--max-calls", "100"], d), 0);
  const pilotCalls = n;
  assert.ok(pilotCalls >= 1 && pilotCalls <= 5, `pilot made ${pilotCalls} calls`);
  assert.match(out.join(""), /pilot complete/);
  assert.equal(await runExperiment(["run", "--live"], d), 1, "a new live run without flags is refused");
  await runExperiment(["run", "--live", "--continue"], d);
  assert.equal(n, 41, "the remaining calls ran once; pilot calls were reused");
  await runExperiment(["run", "--live", "--continue"], d);
  assert.equal(n, 41, "nothing re-run");
});

test("live flow: budget exhaustion, call cap, unknown cost and isolation failure all stop the run", async () => {
  const runWith = async (runner, extra = []) => {
    const dir = mkdtempSync(join(tmpdir(), "cadence-exp-"));
    let n = 0;
    const counted = async (i, o) => (n++, runner(i, o));
    const { d, out } = deps(dir, { runners: { fake: fakeRunner, claude: counted } });
    await runExperiment(["run", "--live", "--model", "m", "--seed", "5", ...extra], d);
    await runExperiment(["run", "--live", "--continue"], d);
    return { n, text: out.join("") };
  };
  const budget = await runWith(liveOk(0.6), ["--max-cost-usd", "1", "--max-calls", "100"]);
  assert.match(budget.text, /budget exhausted/);
  assert.equal(budget.n, 2);
  const cap = await runWith(liveOk(0.01), ["--max-cost-usd", "10", "--max-calls", "6"]);
  assert.match(cap.text, /call cap reached \(6\)/);
  assert.equal(cap.n, 6);
  const nocost = await runWith(async () => ({ ok: true, text: "x", isolation: { verified: true, detail: "" } }), ["--max-cost-usd", "10", "--max-calls", "100"]);
  assert.match(nocost.text, /did not report cost/);
  assert.equal(nocost.n, 2, "stops after one call, each invocation");
  const leak = await runWith(async () => ({ ok: false, error: "isolation failed", isolation: { verified: false, detail: "tools present: Bash" } }), ["--max-cost-usd", "10", "--max-calls", "100"]);
  assert.match(leak.text, /failing closed/);
  assert.equal(leak.n, 2, "stops at the first leak, each invocation");
});

test("failure handling: errored calls are recorded, excluded and retried next time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-exp-"));
  let flaky = true;
  const runner = async (i, o) => (flaky && i.includes("Explain this diff") ? { ok: false, error: "boom" } : fakeRunner(i, o));
  const { d, out } = deps(dir, { runners: { fake: runner, claude: runner } });
  await runExperiment(["run", "--fake", "--seed", "2"], d);
  assert.match(out.join(""), /failed 6/);
  const run = join(dir, "experiment-runs", "20261219-120000-fake-s2");
  assert.equal(JSON.parse(readFileSync(paths(run).responses, "utf-8")).length, 35);
  flaky = false;
  await runExperiment(["run", "--fake", "--run", run], d);
  assert.match(out.join(""), /completed 6 · reused 35 · failed 0/);
});

// ── summary math and the decision rule ──────────────────────────────────────
function synth(scores) {
  // scores: { fixture: { A, B, C, D, flagsD?, flagsB? } }
  const mapping = {};
  const ratings = { responses: {}, fixtures: {} };
  for (const [fx, s] of Object.entries(scores)) {
    for (const arm of ["A", "B", "C", "D"]) {
      const id = `${fx}-${arm}`;
      mapping[id] = { arms: [arm], inputSha: id, fixture: fx };
      ratings.responses[id] = { score: s[arm], flags: (arm === "D" ? s.flagsD : arm === "B" ? s.flagsB : undefined) ?? [], at: "" };
    }
  }
  return { settings: { runner: "fake" }, responses: [], mapping, ratings, calls: [], inputs: [] };
}
const allFx = (fn) => Object.fromEntries(FIXTURES.map((f) => [f.id, fn(f)]));

test("summary: wins/ties/losses and the advance rule", () => {
  const advance = synth(allFx((f) => ({ A: 0, B: 1, C: 1, D: ["return-1", "retry-1", "time-1", "intent-1"].includes(f.id) ? 2 : 1 })));
  const s = summarize(advance);
  assert.deepEqual([s.dVsB.filter((o) => o.result === "win").length, s.dVsB.filter((o) => o.result === "tie").length], [4, 8]);
  assert.equal(s.decision.advance, true);
  assert.equal(s.bVsA.filter((o) => o.result === "win").length, 12);

  const twoLosses = synth(allFx((f) => ({ A: 1, B: 1, C: 1, D: ["return-1", "retry-1", "time-1", "intent-1"].includes(f.id) ? 2 : ["noise-1", "noise-2"].includes(f.id) ? 0 : 1 })));
  assert.equal(summarize(twoLosses).decision.advance, false);

  const intentOnly = synth(allFx((f) => ({ A: 1, B: 1, C: 1, D: f.pair === "intent" ? 2 : 1 })));
  const r = summarize(intentOnly).decision.reasons.join(" ");
  assert.match(r, /won 2/);
  assert.match(r, /no D win outside explicit mode selection/);

  const violation = synth(allFx((f) => ({ A: 1, B: 1, C: 1, D: ["return-1", "retry-1", "time-1", "intent-1"].includes(f.id) ? 2 : 1, flagsD: f.id === "override-1" ? ["unwanted-action"] : [] })));
  const sv = summarize(violation);
  assert.deepEqual(sv.newViolations, ["override-1"]);
  assert.ok(sv.instructionBlockers.includes("override-1:D"));
  assert.equal(sv.decision.advance, false);

  const partial = synth(allFx(() => ({ A: 1, B: 1, C: 1, D: 2 })));
  delete partial.ratings.responses["noise-2-D"];
  const sp = summarize(partial);
  assert.equal(sp.dVsB.length, 11);
  assert.deepEqual(sp.missing.find((m) => m.comparison === "D vs B").fixtures, ["noise-2"]);
  assert.match(sp.decision.reasons[0], /only 11\/12/);
});

test("summary: shared responses (B≡D) tie by construction", () => {
  const inp = synth(allFx(() => ({ A: 1, B: 2, C: 1, D: 0 })));
  for (const f of FIXTURES) {
    delete inp.mapping[`${f.id}-D`];
    inp.mapping[`${f.id}-B`].arms = ["B", "D"];
  }
  assert.ok(compare(inp, "D", "B").outcomes.every((o) => o.result === "tie"));
});

test("helpers: median, score and flag parsing", () => {
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(parseScore("2"), 2);
  assert.equal(parseScore("3"), null);
  assert.deepEqual(parseFlags("i a"), ["invented", "unwanted-action"]);
  assert.equal(parseFlags("x"), null);
  assert.deepEqual(parseFlags(""), []);
});

test("dry run: renders every input + sealed audit with no runner at all", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-exp-"));
  const explode = async () => { throw new Error("must not be called"); };
  const { d, out } = deps(dir, { runners: { fake: explode, claude: explode }, claudeHelp: () => { throw new Error("must not be called"); } });
  assert.equal(await runExperiment(["dry-run", "--mode-controls"], d), 0);
  assert.match(out.join(""), /50 inputs/);
  const run = join(dir, "experiment-runs", "dry-20261219-120000-s1");
  assert.ok(existsSync(join(run, "sealed", "audit.md")));
  assert.equal(JSON.parse(readFileSync(join(run, "sealed", "inputs.json"), "utf-8")).length, 50);
});
