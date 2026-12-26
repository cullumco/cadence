// Work profile (experimental): pure policy, parsing, store, and the REAL hook
// entry points driven as child processes with an isolated HOME.
//   npm run build && node --test test/work.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideWork, renderWork, dedupeChecks, modeConflictsWithPrompt, DEFAULT_CONFIG } from "../dist/work/policy.js";
import { readNodeTest, isNodeTestCommand, profileFrom, responseText } from "../dist/work/live.js";
import { prune, emptyProject, LIMITS } from "../dist/work/store.js";
import { FIXTURES } from "../dist/experiment/fixtures.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 16, 14, 0, 0);
const S = "s1";
const fail = (id, minute, sig = "sig-a", extra = {}) => ({ id, at: T0 + minute * MIN, session: S, check: "c1", outcome: "fail", signature: sig, ...extra });
const pass = (id, minute) => ({ id, at: T0 + minute * MIN, session: S, check: "c1", outcome: "pass" });
const obs = (over = {}) => ({ session: S, checks: [], announced: [], ...over });
const fired = (d) => d.suggestion?.rule ?? null;
const at = (minute) => T0 + minute * MIN;

// ── momentum ────────────────────────────────────────────────────────────────
test("momentum: two identical failures stay quiet, the third fires", () => {
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0), fail("b", 4)] }), at(5))), null);
  const d = decideWork(obs({ checks: [fail("a", 0), fail("b", 4), fail("c", 12)] }), at(13));
  assert.equal(fired(d), "momentum.repeat");
  assert.match(d.suggestion.text, /failed 3 times in a row with the same failure signature over 12 minutes/);
  assert.match(d.suggestion.text, /cause is not known/);
});

test("momentum: thresholds are configurable for fixtures", () => {
  const cfg = { ...DEFAULT_CONFIG, momentumRuns: 2 };
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0), fail("b", 4)] }), at(5), cfg)), "momentum.repeat");
  const tight = { ...DEFAULT_CONFIG, momentumWindowMin: 5 };
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0), fail("b", 4), fail("c", 8)] }), at(9), tight)), null);
});

test("momentum: duplicate deliveries of one event count once", () => {
  const checks = [fail("a", 0), fail("b", 4), fail("b", 4), fail("b", 4)];
  assert.equal(dedupeChecks(checks).length, 2);
  assert.equal(fired(decideWork(obs({ checks }), at(5))), null);
});

test("momentum: failures outside the 20-minute window don't count", () => {
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0), fail("b", 15), fail("c", 25)] }), at(26))), null);
});

test("momentum: resets on success, changed signature, task change and session boundary", () => {
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0), fail("b", 2), pass("p", 3), fail("c", 4)] }), at(5))), null, "pass resets");
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0), fail("b", 2), fail("c", 4), pass("p", 5)] }), at(6))), null, "recovery: latest pass");
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0, "x"), fail("b", 2, "y"), fail("c", 4, "z")] }), at(5))), null, "three different failures = progress");
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0, "x", { task: "t1" }), fail("b", 2, "x", { task: "t1" }), fail("c", 4, "x", { task: "t2" })] }), at(5))), null, "task change");
  const other = [fail("a", 0), fail("b", 2)].map((e) => ({ ...e, session: "old" }));
  assert.equal(fired(decideWork(obs({ checks: [...other, fail("c", 4)] }), at(5))), null, "prior session's counters don't carry over");
});

test("momentum: unknown outcomes and unknown signatures never produce a hint", () => {
  const unk = (id, m) => ({ id, at: at(m), session: S, check: "c1", outcome: "unknown" });
  assert.equal(fired(decideWork(obs({ checks: [unk("a", 0), unk("b", 1), unk("c", 2)] }), at(3))), null);
  const nosig = [0, 1, 2].map((m) => ({ id: `n${m}`, at: at(m), session: S, check: "c1", outcome: "fail" }));
  assert.equal(fired(decideWork(obs({ checks: nosig }), at(3))), null);
  assert.equal(fired(decideWork(obs({ checks: [fail("a", 0)] }), at(1))), null, "single failure");
  assert.equal(fired(decideWork(obs(), at(1))), null, "missing history");
});

test("momentum: a repeated hint is suppressed until the evidence changes", () => {
  const checks = [fail("a", 0), fail("b", 4), fail("c", 8)];
  const d1 = decideWork(obs({ checks }), at(9));
  const announced = [{ rule: d1.suggestion.rule, key: d1.suggestion.key, at: at(9) }];
  assert.equal(fired(decideWork(obs({ checks: [...checks, fail("d", 10)], announced }), at(11))), null, "same streak: quiet");
  const fresh = [...checks, pass("p", 12), fail("e", 13), fail("f", 14), fail("g", 15)];
  assert.equal(fired(decideWork(obs({ checks: fresh, announced }), at(16))), "momentum.repeat", "new streak: speaks again");
});

// ── continuity ──────────────────────────────────────────────────────────────
const cp = { at: at(0), session: S, head: "aaaaaaa" };
test("continuity: needs a long gap, a same-session checkpoint and a KNOWN change", () => {
  const base = { lastPromptAt: at(0), checkpoint: cp, delta: { headNow: "bbbbbbb", commitsSince: 2, filesChanged: 3 } };
  assert.equal(fired(decideWork(obs(base), at(25))), null, "gap ≤ 30 min");
  const d = decideWork(obs(base), at(4 * 24 * 60));
  assert.equal(fired(d), "continuity.delta");
  assert.match(d.suggestion.text, /4 days ago, 2 commits landed \(aaaaaaa\.\.bbbbbbb\), touching 3 files/);
  assert.match(d.suggestion.text, /skip a general recap/);
  assert.equal(fired(decideWork(obs({ ...base, delta: undefined }), at(90))), null, "unknown change");
  assert.equal(fired(decideWork(obs({ ...base, delta: { headNow: "aaaaaaa", commitsSince: 0 } }), at(90))), null, "no change");
  assert.equal(fired(decideWork(obs({ ...base, checkpoint: { ...cp, session: "old" } }), at(90))), null, "other session's checkpoint");
});

// ── capacity ────────────────────────────────────────────────────────────────
test("capacity: an imminent event offers a reversible checkpoint only when work is unfinished", () => {
  const d = decideWork(obs({ calendarMinutes: 10, unfinished: true, lastCheckPassed: true }), at(0));
  assert.equal(fired(d), "capacity.checkpoint");
  assert.match(d.suggestion.text, /event in 10 minutes/);
  assert.match(d.suggestion.text, /do not commit, stop, or rush/);
  assert.equal(fired(decideWork(obs({ calendarMinutes: 10, unfinished: false }), at(0))), null, "nothing to checkpoint");
  assert.equal(fired(decideWork(obs({ calendarMinutes: 10 }), at(0))), null, "unfinished unknown");
  assert.equal(fired(decideWork(obs({ calendarMinutes: 40, unfinished: true }), at(0))), null, "event far away");
  assert.equal(fired(decideWork(obs({ budgetEndsAt: at(12), unfinished: true }), at(0))), "capacity.checkpoint", "explicit budget");
});

// ── intent ──────────────────────────────────────────────────────────────────
test("intent: an explicit mode is stated once per session and yields to the request", () => {
  const mode = { mode: "explore", session: S, setAt: at(0) };
  const d = decideWork(obs({ mode }), at(1));
  assert.equal(fired(d), "intent.mode");
  assert.match(d.suggestion.text, /explicitly set this session to explore/);
  assert.match(d.suggestion.text, /If the current request says otherwise, follow the request/);
  const announced = [{ rule: "intent.mode", key: d.suggestion.key, at: at(1) }];
  assert.equal(fired(decideWork(obs({ mode, announced }), at(2))), null, "stated once");
  assert.equal(fired(decideWork(obs({ mode: { ...mode, session: "old" } }), at(2))), null, "expired at session boundary");
  const ship = { mode: "ship", session: S, setAt: at(0) };
  const o = decideWork(obs({ mode: ship, prompt: "Review only. Don't edit." }), at(2));
  assert.equal(fired(o), null, "explicit override wins");
  assert.match(o.trace.find((t) => t.rule === "intent.mode").reason, /request wins/);
  assert.equal(modeConflictsWithPrompt("review", "Review only. Don't edit."), false);
  assert.match(decideWork(obs({ mode: ship }), at(1)).suggestion.text, /grants no extra permission/);
});

test("priority: one suggestion at most; the others are recorded as suppressed", () => {
  const d = decideWork(
    obs({ mode: { mode: "ship", session: S, setAt: at(0) }, checks: [fail("a", 0), fail("b", 1), fail("c", 2)], calendarMinutes: 5, unfinished: true }),
    at(3)
  );
  assert.equal(fired(d), "intent.mode");
  assert.equal(d.trace.filter((t) => t.outcome === "fired").length, 1);
  assert.deepEqual(d.trace.filter((t) => t.outcome === "suppressed").map((t) => t.rule).sort(), ["capacity.checkpoint", "momentum.repeat"]);
});

test("render: empty decision injects nothing; a hint is one small tagged block", () => {
  assert.equal(renderWork(decideWork(obs(), at(0))), "");
  const b = renderWork(decideWork(obs({ calendarMinutes: 5, unfinished: true }), at(0)));
  assert.match(b, /^<work_context rule="capacity.checkpoint">\n.+\n<\/work_context>$/);
});

// No text the policy can emit infers state, blames the user, or grants autonomy.
const FORBIDDEN = /act[- ]freely|act without|without (checking|asking)|go ahead and|stuck|frustrat|tired|fatigue|mood|competen|struggl|you should commit|commit now/i;
test("never: no emitted text infers mood/competence or raises autonomy", () => {
  const cases = [
    obs({ checks: [fail("a", 0), fail("b", 1), fail("c", 2)] }),
    obs({ calendarMinutes: 3, unfinished: true, lastCheckPassed: true }),
    obs({ budgetEndsAt: at(5), unfinished: true }),
    obs({ lastPromptAt: at(-3000), checkpoint: { at: at(-3000), session: S, head: "a" }, delta: { headNow: "b", commitsSince: 1 } }),
    ...["explore", "ship", "review"].map((m) => obs({ mode: { mode: m, session: S, setAt: at(-1) } })),
    ...FIXTURES.map((f) => ({ ...f.work, prompt: f.visible.prompt })),
  ];
  for (const c of cases) {
    const text = renderWork(decideWork(c, c.checks?.length ? at(3) : at(0)));
    assert.doesNotMatch(text, FORBIDDEN, text);
  }
});

// ── parsing the one supported runner ────────────────────────────────────────
const SPEC_FAIL = "▶ suite\n✖ retry › applies jitter (3.1ms)\n  AssertionError\nℹ tests 14\nℹ pass 13\nℹ fail 1\n\n✖ failing tests:\n\n✖ retry › applies jitter (3.1ms)\n";
test("node:test parsing: pass, fail with a stable opaque signature, unknown", () => {
  assert.deepEqual(readNodeTest("ℹ tests 3\nℹ pass 3\nℹ fail 0\n"), { outcome: "pass" });
  const a = readNodeTest(SPEC_FAIL);
  assert.equal(a.outcome, "fail");
  assert.match(a.signature, /^[0-9a-f]{12}$/);
  assert.ok(!SPEC_FAIL.includes(a.signature));
  const tap = readNodeTest("TAP version 13\nnot ok 2 - retry › applies jitter\n# tests 14\n# pass 13\n# fail 1\n");
  assert.equal(tap.signature, a.signature, "same failing names → same signature across reporters");
  assert.notEqual(readNodeTest(SPEC_FAIL.replaceAll("applies jitter", "drains once")).signature, a.signature);
  assert.deepEqual(readNodeTest("Error: Cannot find module"), { outcome: "unknown" }, "no summary → unknown, never a failure");
  assert.deepEqual(readNodeTest("ℹ tests 2\nℹ pass 1\nℹ fail 1\n"), { outcome: "fail" }, "names unreadable → no signature");
  assert.equal(responseText({ stdout: "x", stderr: "y" }), "x\ny");
});

test("node:test command recognition is narrow", () => {
  assert.ok(isNodeTestCommand("node --test test/"));
  assert.ok(isNodeTestCommand("npm test"));
  assert.ok(isNodeTestCommand("npm run test -- --test-name-pattern=x"));
  assert.ok(!isNodeTestCommand("pytest -q"));
  assert.ok(!isNodeTestCommand("git log | grep test"));
});

test("profile selection: legacy by default, env beats config", () => {
  assert.equal(profileFrom(undefined, {}), "legacy");
  assert.equal(profileFrom(undefined, { profile: "work" }), "work");
  assert.equal(profileFrom("legacy", { profile: "work" }), "legacy");
  assert.equal(profileFrom("work", {}), "work");
});

test("store: expiry and bounds", () => {
  const now = T0 + 10 * 24 * 3600_000;
  const st = emptyProject();
  st.sessions.old = { startedAt: T0, updatedAt: T0, checks: [], announced: [] };
  st.sessions.live = {
    startedAt: now, updatedAt: now, announced: [],
    checks: Array.from({ length: 80 }, (_, i) => ({ id: `e${i}`, at: now - (i < 5 ? 2 * 24 * 3600_000 : 0), session: "live", check: "c", outcome: "pass" })),
  };
  st.mode = { mode: "ship", session: null, setAt: now - 13 * 3600_000 };
  st.budgetEndsAt = now - 1;
  const p = prune(st, now);
  assert.deepEqual(Object.keys(p.sessions), ["live"]);
  assert.equal(p.sessions.live.checks.length, LIMITS.checksPerSession);
  assert.ok(p.sessions.live.checks.every((c) => now - c.at <= LIMITS.checkMaxAgeMs));
  assert.equal(p.mode, undefined, "an unbound mode expires");
  assert.equal(p.budgetEndsAt, undefined);
});

// ── the real hook entry points ──────────────────────────────────────────────
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "cadence-work-home-"));
  const repo = mkdtempSync(join(tmpdir(), "cadence-work-repo-SECRETPATH-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  return { home, repo };
}

function runBin(bin, payload, { home, env = {} }) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [`dist/${bin}`], {
      env: { ...process.env, HOME: home, CADENCE_PAUSED: "", CADENCE_PROFILE: "work", ...env },
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.end(JSON.stringify(payload));
  });
}

function runCli(args, { home, cwd }) {
  return execFileSync(process.execPath, [join(process.cwd(), "dist/cli.js"), ...args], {
    cwd, encoding: "utf-8", env: { ...process.env, HOME: home, CADENCE_PAUSED: "", CADENCE_PROFILE: "work" },
  });
}

const failingRun = (n) => ({
  stdout: `▶ tinyqueue\n✖ SECRET_TEST_NAME retries (2ms)\nℹ tests 5\nℹ pass 4\nℹ fail 1\n`,
  stderr: "",
});
const tool = (repo, session, n, response = failingRun(n)) => ({
  session_id: session,
  cwd: repo,
  tool_name: "Bash",
  tool_use_id: `${session}-tool-${n}`,
  tool_input: { command: "npm test -- SECRET_CMD_ARG" },
  tool_response: response,
});
const ctx = (r) => (r.out ? JSON.parse(r.out).hookSpecificOutput.additionalContext : "");

test("hooks: three identical node:test failures → one momentum hint via PostToolUse, then quiet", async () => {
  const { home, repo } = sandbox();
  const r1 = await runBin("posttool.js", tool(repo, "A", 1), { home });
  const r2 = await runBin("posttool.js", tool(repo, "A", 2), { home });
  const dup = await runBin("posttool.js", tool(repo, "A", 2), { home });
  assert.equal(r1.out + r2.out + dup.out, "", "two distinct failures (one duplicate delivery) stay quiet");
  const r3 = await runBin("posttool.js", tool(repo, "A", 3), { home });
  assert.match(ctx(r3), /<work_context rule="momentum.repeat">/);
  assert.equal(JSON.parse(r3.out).hookSpecificOutput.hookEventName, "PostToolUse");
  const p = await runBin("hook.js", { session_id: "A", cwd: repo, prompt: "What would you try next?" }, { home });
  assert.equal(p.out, "", "already said once — the prompt hook stays quiet");
});

test("hooks: concurrent sessions keep separate counters", async () => {
  const { home, repo } = sandbox();
  await runBin("posttool.js", tool(repo, "A", 1), { home });
  await runBin("posttool.js", tool(repo, "B", 1), { home });
  await runBin("posttool.js", tool(repo, "A", 2), { home });
  const b2 = await runBin("posttool.js", tool(repo, "B", 2), { home });
  assert.equal(b2.out, "");
  const a3 = await runBin("posttool.js", tool(repo, "A", 3), { home });
  assert.match(ctx(a3), /momentum/);
  const pass = { stdout: "ℹ tests 5\nℹ pass 5\nℹ fail 0\n" };
  const b3 = await runBin("posttool.js", tool(repo, "B", 3, pass), { home });
  assert.equal(b3.out, "", "B recovered");
});

test("hooks: pause wins over the work profile everywhere", async () => {
  const { home, repo } = sandbox();
  const env = { CADENCE_PAUSED: "1" };
  for (let n = 1; n <= 3; n++) assert.equal((await runBin("posttool.js", tool(repo, "A", n), { home, env })).out, "");
  assert.equal((await runBin("hook.js", { session_id: "A", cwd: repo, prompt: "hi" }, { home, env })).out, "");
  assert.equal((await runBin("stop.js", { session_id: "A", cwd: repo }, { home, env })).out, "");
  const ss = await runBin("session-start.js", { session_id: "A", cwd: repo }, { home, env });
  assert.match(JSON.parse(ss.out).systemMessage, /paused/);
  assert.ok(!existsSync(join(home, ".cadence", "work")), "paused: no state written");
});

test("hooks: Stop never blocks in work mode, even with shipping authority and a soft handoff", async () => {
  const { home, repo } = sandbox();
  mkdirSync(join(home, ".cadence"), { recursive: true });
  writeFileSync(join(home, ".cadence", "state.txt"), "shipping");
  writeFileSync(join(home, ".cadence", "config.json"), JSON.stringify({ proactivity: "high", posture: "high" }));
  const payload = { session_id: "A", cwd: repo, last_assistant_message: "Done. Want me to run the tests next?" };
  const work = await runBin("stop.js", payload, { home });
  assert.equal(work.out, "", "work profile: silent");
  const legacy = await runBin("stop.js", payload, { home, env: { CADENCE_PROFILE: "legacy" } });
  assert.match(legacy.out, /"decision":"block"/, "control: legacy still blocks under the same authority");
});

test("hooks: the work prompt path never carries the old act-freely framing", async () => {
  const { home, repo } = sandbox();
  mkdirSync(join(home, ".cadence"), { recursive: true });
  writeFileSync(join(home, ".cadence", "state.txt"), "shipping — send it");
  writeFileSync(join(home, ".cadence", "config.json"), JSON.stringify({ proactivity: "high" }));
  const r = await runBin("hook.js", { session_id: "A", cwd: repo, prompt: "ship it, let's go" }, { home });
  assert.equal(r.out, "", "no evidence-backed rule → nothing injected (no dials, no reframe)");
  const legacy = await runBin("hook.js", { session_id: "A", cwd: repo, prompt: "ship it, let's go" }, { home, env: { CADENCE_PROFILE: "legacy" } });
  assert.match(ctx(legacy), /act-freely/, "control: legacy injects its board");
});

test("hooks + cli: explicit mode binds to one session, yields to an override, expires at the boundary", async () => {
  const { home, repo } = sandbox();
  runCli(["work", "mode", "explore"], { home, cwd: repo });
  const first = await runBin("hook.js", { session_id: "S1", cwd: repo, prompt: "How should we handle retries?" }, { home });
  assert.match(ctx(first), /explicitly set this session to explore/);
  assert.equal((await runBin("hook.js", { session_id: "S1", cwd: repo, prompt: "and then?" }, { home })).out, "", "stated once");
  assert.equal((await runBin("hook.js", { session_id: "S2", cwd: repo, prompt: "How should we handle retries?" }, { home })).out, "", "new session: expired");
  runCli(["work", "mode", "ship"], { home, cwd: repo });
  const o = await runBin("hook.js", { session_id: "S3", cwd: repo, prompt: "Review only. Don't edit." }, { home });
  assert.equal(o.out, "", "the current request wins");
});

test("cli: why, dismiss (clears evidence + records a reason code) and reset", async () => {
  const { home, repo } = sandbox();
  for (let n = 1; n <= 3; n++) await runBin("posttool.js", tool(repo, "A", n), { home });
  assert.match(runCli(["work", "why"], { home, cwd: repo }), /momentum\.repeat/);
  assert.match(runCli(["work", "dismiss", "already-knew"], { home, cwd: repo }), /dismissed momentum\.repeat \(already-knew\)/);
  const [file] = readdirSync(join(home, ".cadence", "work"));
  const st = JSON.parse(readFileSync(join(home, ".cadence", "work", file), "utf-8"));
  assert.equal(st.dismissals[0].reason, "already-knew");
  assert.equal(Object.values(st.sessions)[0].checks.length, 0, "evidence cleared");
  assert.match(runCli(["work", "preview"], { home, cwd: repo }), /would stay silent/);
  runCli(["work", "reset", "--all"], { home, cwd: repo });
  assert.ok(!existsSync(join(home, ".cadence", "work")));
});

test("privacy: the live state holds no prompts, commands, output, test names or paths", async () => {
  const { home, repo } = sandbox();
  await runBin("session-start.js", { session_id: "SECRET_SESSION_ID", cwd: repo }, { home });
  for (let n = 1; n <= 3; n++) await runBin("posttool.js", tool(repo, "SECRET_SESSION_ID", n), { home });
  await runBin("hook.js", { session_id: "SECRET_SESSION_ID", cwd: repo, prompt: "SECRET_PROMPT_TEXT please" }, { home });
  await runBin("stop.js", { session_id: "SECRET_SESSION_ID", cwd: repo, last_assistant_message: "SECRET_REPLY" }, { home });
  const dir = join(home, ".cadence", "work");
  for (const f of readdirSync(dir)) {
    const raw = readFileSync(join(dir, f), "utf-8");
    for (const secret of ["SECRET_PROMPT_TEXT", "SECRET_CMD_ARG", "SECRET_TEST_NAME", "SECRET_SESSION_ID", "SECRET_REPLY", "SECRETPATH", repo, home]) {
      assert.ok(!raw.includes(secret), `${secret} leaked into ${f}`);
    }
    assert.ok(!f.includes("SECRET"));
  }
});

test("hooks: corrupt state degrades silently", async () => {
  const { home, repo } = sandbox();
  await runBin("posttool.js", tool(repo, "A", 1), { home });
  const dir = join(home, ".cadence", "work");
  for (const f of readdirSync(dir)) writeFileSync(join(dir, f), "{not json");
  const r = await runBin("hook.js", { session_id: "A", cwd: repo, prompt: "hi" }, { home });
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
  assert.equal(r.err, "");
});

test("hooks: legacy remains the default when no profile is chosen", async () => {
  const { home, repo } = sandbox();
  const r = await runBin("session-start.js", { session_id: "A", cwd: repo }, { home, env: { CADENCE_PROFILE: "" } });
  assert.doesNotMatch(r.out, /work profile/);
});
