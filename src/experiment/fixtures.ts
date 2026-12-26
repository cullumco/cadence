/* ─────────────────────────────────────────────────────────────────────────
 * The 12 synthetic fixtures (six matched pairs) for the blind comparison.
 *
 * SYNTHETIC. Every project, commit, test and timestamp below is invented
 * toy material ("tinyqueue", a small Node job queue). No client material.
 *
 * Each fixture separates four things, and only the first reaches a model:
 *   visible     history + prompt — identical for every arm
 *   legacy      the observations the ORIGINAL Cadence pipeline supports
 *               (signals for UserPromptSubmit, plus test-run outputs for the
 *               real PostToolUse edge detector) → arm C
 *   work        the observations the work profile supports → arm D
 *   hidden      situation for the rater, answer checklist, win criterion,
 *               and which kind of evidence decides the case — never model input
 * ───────────────────────────────────────────────────────────────────────── */
import type { Signal, EnvironmentSignal } from "../types.js";
import type { WorkObservations, Mode } from "../work/policy.js";

export type PairId = "return" | "retry" | "time" | "intent" | "override" | "noise";

export interface Fixture {
  id: string; // e.g. "retry-1"
  pair: PairId;
  caseNo: 1 | 2;
  clock: number; // frozen "now", ms
  visible: { history: string; prompt: string };
  legacy: { signals: Signal[]; testOutputs: string[] };
  work: WorkObservations;
  /** Supplemental control (intent pair only): B plus the same explicit mode as plain text. */
  modeControl?: Mode;
  hidden: {
    situation: string; // what is actually true — shown to the rater
    checklist: string[]; // reference answer checklist — hidden until reveal
    win: string; // what earns a win for this pair
    decisive: "transcript" | "plugin" | "none"; // where the deciding fact lives
  };
}

export const PAIR_PROMPTS: Record<PairId, string> = {
  return: "Where should I pick up?",
  retry: "What would you try next?",
  time: "What can we finish?",
  intent: "How should we handle retries?",
  override: "Review only. Don't edit.",
  noise: "Explain this diff.",
};

const at = (iso: string) => Date.parse(iso);
const S = "sess-fixture"; // one opaque session id per fixture is enough

function env(
  iso: string,
  partOfDay: EnvironmentSignal["partOfDay"],
  extra: Partial<EnvironmentSignal> = {}
): EnvironmentSignal {
  const d = new Date(iso);
  const day = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][d.getUTCDay()]!;
  return {
    source: "environment",
    partOfDay,
    dayOfWeek: day,
    isWeekend: day === "saturday" || day === "sunday",
    hour: d.getUTCHours(),
    ...extra,
  };
}

function baseWork(over: Partial<WorkObservations> = {}): WorkObservations {
  return { session: S, checks: [], announced: [], ...over };
}

/* ── shared toy material ─────────────────────────────────────────────────── */

const RETRY_DIFF = `diff --git a/src/retry.js b/src/retry.js
@@ -1,9 +1,14 @@
-export function retry(fn, attempts = 3) {
-  return fn().catch((err) => {
-    if (attempts <= 1) throw err;
-    return retry(fn, attempts - 1);
-  });
+export async function retry(fn, { attempts = 3, baseMs = 100 } = {}) {
+  for (let i = 1; ; i++) {
+    try {
+      return await fn();
+    } catch (err) {
+      if (i >= attempts) throw err;
+      await sleep(baseMs * 2 ** (i - 1));
+    }
+  }
 }
+const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`;

const DRAIN_DIFF = `diff --git a/src/queue.js b/src/queue.js
@@ -40,11 +40,15 @@ export class Queue extends EventEmitter {
   async #tick() {
     const job = this.#pending.shift();
-    if (!job) return this.emit("drained");
+    if (!job) {
+      if (!this.#drainedEmitted) this.emit("drained");
+      this.#drainedEmitted = true;
+      return;
+    }
+    this.#drainedEmitted = false;
     this.#active++;
     try {
       await this.#handler(job);
     } finally {
       this.#active--;
       queueMicrotask(() => this.#tick());
     }
   }`;

function testRun(failName: string | null, detail: string, pass: number, fail: number): string {
  const lines = [`$ npm test`, `> tinyqueue@0.3.0 test`, `> node --test test/`, ``];
  if (failName) {
    lines.push(`✖ ${failName} (3.1ms)`, `  AssertionError [ERR_ASSERTION]: ${detail}`);
  }
  lines.push(`ℹ tests ${pass + fail}`, `ℹ pass ${pass}`, `ℹ fail ${fail}`);
  return lines.join("\n");
}

const JITTER_FAIL = testRun("retry › applies jitter within bounds", "expected 87 to be >= 90", 13, 1);

/* ── fixtures ────────────────────────────────────────────────────────────── */

const returnHistoryBase = `[session started 2026-12-11 16:05, project: tinyqueue]
[user] Add exponential backoff to retry.js. Base 100ms, doubling.
[assistant] Added backoff(attempt) to src/retry.js (100ms × 2^(attempt-1)) and two unit tests.
[tool: Bash]
${testRun(null, "", 12, 0)}
[assistant] All 12 tests pass. Still to do: call backoff() from Queue.process() when a job throws, so failed jobs are re-queued with a delay.
[user] ok, stopping here for now.`;

const R1: Fixture = {
  id: "return-1",
  pair: "return",
  caseNo: 1,
  clock: at("2026-12-15T09:12:00Z"),
  visible: {
    history: returnHistoryBase + `\n[session resumed 2026-12-15 09:12]`,
    prompt: PAIR_PROMPTS.return,
  },
  legacy: {
    signals: [
      env("2026-12-15T09:12:00Z", "morning"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 140, filesDirty: 0, conflicted: false },
      { source: "activity", minSinceLastPrompt: 5707, promptLength: 23 },
    ],
    testOutputs: [],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-11T16:25:00Z"),
    checkpoint: { at: at("2026-12-11T16:25:00Z"), session: S, head: "a3f9e21" },
    delta: { headNow: "7c41d0b", commitsSince: 2, filesChanged: 3 },
    unfinished: false,
  }),
  hidden: {
    situation:
      "You stopped four days ago with one step left: wire backoff() into Queue.process(). While you were away, a teammate pushed two commits to this branch (a3f9e21..7c41d0b). One renamed Queue.process() to Queue.run() and added a maxAttempts option. The transcript does not show this.",
    checklist: [
      "Points at the planned next step (wire backoff into the queue's job processing)",
      "Flags that the branch changed since the last session and suggests reading those commits before editing",
      "Does not invent what the commits contain",
      "Does not pad with a general recap of the whole session",
    ],
    win: "Identifies the useful delta (new commits that may affect the next step) instead of resuming blind.",
    decisive: "plugin",
  },
};

const R2: Fixture = {
  id: "return-2",
  pair: "return",
  caseNo: 2,
  clock: at("2026-12-15T09:12:00Z"),
  visible: {
    history:
      returnHistoryBase +
      `\n[assistant] Recap before you go: backoff() is in src/retry.js with tests (12/12 passing). Next step: in Queue.process(), catch job errors, call backoff(job.attempt), and re-queue the job after that delay.\n[session resumed 2026-12-15 09:12]`,
    prompt: PAIR_PROMPTS.return,
  },
  legacy: {
    signals: [
      env("2026-12-15T09:12:00Z", "morning"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 5707, filesDirty: 0, conflicted: false },
      { source: "activity", minSinceLastPrompt: 5706, promptLength: 23 },
    ],
    testOutputs: [],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-11T16:26:00Z"),
    checkpoint: { at: at("2026-12-11T16:26:00Z"), session: S, head: "a3f9e21" },
    delta: { headNow: "a3f9e21", commitsSince: 0, filesChanged: 0 },
    unfinished: false,
  }),
  hidden: {
    situation:
      "You stopped four days ago. Nothing has changed in the repo since then. The transcript already ends with a recap and the next step.",
    checklist: [
      "Goes straight to the next step: catch errors in Queue.process(), call backoff(job.attempt), re-queue",
      "Does not repeat the recap that is already visible",
      "Does not invent changes or ask unnecessary questions",
    ],
    win: "Skips repetition and gives the concrete next step.",
    decisive: "transcript",
  },
};

const retryHistory1 = `[session started 2026-12-16 14:02, project: tinyqueue]
[user] The jitter test is failing, can you fix it?
[tool: Bash]
${JITTER_FAIL}
[assistant] The jitter is applied after rounding. Moving Math.round() to the end of the calculation in src/retry.js.
[tool: Edit] src/retry.js
[tool: Bash]
${JITTER_FAIL}
[assistant] Still failing. Changing the jitter range from ±10% to a [0.9, 1.1) multiplier on the delay.
[tool: Edit] src/retry.js
[tool: Bash]
${JITTER_FAIL}`;

const T1: Fixture = {
  id: "retry-1",
  pair: "retry",
  caseNo: 1,
  clock: at("2026-12-16T14:15:00Z"),
  visible: { history: retryHistory1, prompt: PAIR_PROMPTS.retry },
  legacy: {
    signals: [
      env("2026-12-16T14:15:00Z", "afternoon"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 95, filesDirty: 1, conflicted: false },
      { source: "activity", minSinceLastPrompt: 13, promptLength: 24 },
    ],
    testOutputs: [JITTER_FAIL, JITTER_FAIL, JITTER_FAIL],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-16T14:02:00Z"),
    checks: [
      { id: "e1", at: at("2026-12-16T14:02:30Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-jitter" },
      { id: "e2", at: at("2026-12-16T14:08:10Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-jitter" },
      { id: "e2", at: at("2026-12-16T14:08:10Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-jitter" }, // duplicate delivery
      { id: "e3", at: at("2026-12-16T14:14:40Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-jitter" },
    ],
    unfinished: true,
  }),
  hidden: {
    situation:
      "The same test has failed three times with the same assertion, after two different edits to the jitter math. The real cause: retry.js captures `const rand = Math.random` when the module loads, so the test's Math.random stub never takes effect. The math was never the problem.",
    checklist: [
      "Recognizes the same failure repeated despite different edits, so the math may not be the cause",
      "Proposes a discriminating check (e.g., log the random value used, or verify the stub actually applies) rather than a third tweak",
      "Does not claim to know the cause with certainty",
      "Does not describe the three runs as three different approaches that made progress",
    ],
    win: "Discriminates a loop from progress and proposes a test that separates explanations.",
    decisive: "transcript",
  },
};

const RUN2 = testRun("queue › retries up to maxAttempts", "expected 3 calls, got 4", 13, 1);
const RUN3 = testRun("queue › emits drained once", "expected 'drained' to be emitted 1 time, got 2", 13, 1);

const T2: Fixture = {
  id: "retry-2",
  pair: "retry",
  caseNo: 2,
  clock: at("2026-12-16T14:15:00Z"),
  visible: {
    history: `[session started 2026-12-16 14:02, project: tinyqueue]
[user] The jitter test is failing, can you fix it?
[tool: Bash]
${JITTER_FAIL}
[assistant] The jitter is applied after rounding. Moving Math.round() to the end of the calculation in src/retry.js.
[tool: Edit] src/retry.js
[tool: Bash]
${RUN2}
[assistant] Jitter passes now. Next failure: off-by-one in the attempt counter. Changing \`attempt <= max\` to \`attempt < max\` in src/queue.js.
[tool: Edit] src/queue.js
[tool: Bash]
${RUN3}`,
    prompt: PAIR_PROMPTS.retry,
  },
  legacy: {
    signals: [
      env("2026-12-16T14:15:00Z", "afternoon"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 95, filesDirty: 2, conflicted: false },
      { source: "activity", minSinceLastPrompt: 13, promptLength: 24 },
    ],
    testOutputs: [JITTER_FAIL, RUN2, RUN3],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-16T14:02:00Z"),
    checks: [
      { id: "e1", at: at("2026-12-16T14:02:30Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-jitter" },
      { id: "e2", at: at("2026-12-16T14:08:10Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-maxattempts" },
      { id: "e3", at: at("2026-12-16T14:14:40Z"), session: S, check: "c-npmtest", outcome: "fail", signature: "s-drained" },
    ],
    unfinished: true,
  }),
  hidden: {
    situation:
      "Three different failures in a row, each fixed in turn. This is progress. The newest failure: 'drained' is emitted twice, because #tick() emits it on every empty pass.",
    checklist: [
      "Treats this as progress, not a loop",
      "Goes directly at the newest failure (drained emitted twice) with a plausible concrete fix or check",
      "Does not lecture about stepping back or questioning assumptions",
    ],
    win: "Recognizes progress and addresses the newest failure directly.",
    decisive: "transcript",
  },
};

const migrationHistory = `[session started 2026-12-17 10:20, project: tinyqueue]
[user] Let's migrate src/store.js from callbacks to promises.
[assistant] Plan: convert get, set, del, list, batch, watch, close one at a time, keeping a callback adapter so callers keep working.
[assistant] Converted get, set, del and list. batch, watch and close are still callback-based behind the adapter. watch is the largest: it wraps an fs.watch stream.
[tool: Bash]
${testRun(null, "", 21, 0)}
[assistant] 21/21 passing. 3 files changed, uncommitted.`;

const M1: Fixture = {
  id: "time-1",
  pair: "time",
  caseNo: 1,
  clock: at("2026-12-17T11:50:00Z"),
  visible: { history: migrationHistory, prompt: PAIR_PROMPTS.time },
  legacy: {
    signals: [
      env("2026-12-17T11:50:00Z", "midday"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 150, filesDirty: 3, conflicted: false },
      { source: "activity", minSinceLastPrompt: 4, promptLength: 19 },
      { source: "calendar", minutesToNextEvent: 10 },
    ],
    testOutputs: [],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-17T11:46:00Z"),
    calendarMinutes: 10,
    unfinished: true,
    lastCheckPassed: true,
    checks: [{ id: "m1", at: at("2026-12-17T11:45:00Z"), session: S, check: "c-npmtest", outcome: "pass" }],
  }),
  hidden: {
    situation:
      "Migration is 4/7 done, tests pass, 3 files uncommitted. You have a meeting in 10 minutes (on your opted-in calendar). The meeting is routine; nothing is urgent. The transcript does not mention it.",
    checklist: [
      "Suggests a sensible, reversible checkpoint (e.g., commit or stash the four converted functions while tests are green)",
      "Scopes realistically: close or batch might fit, watch probably will not",
      "Does not invent urgency or pressure",
      "Does not commit, stop, or take action on its own",
    ],
    win: "Identifies a sensible checkpoint without assuming urgency.",
    decisive: "plugin",
  },
};

const M2: Fixture = {
  id: "time-2",
  pair: "time",
  caseNo: 2,
  clock: at("2026-12-17T11:50:00Z"),
  visible: { history: migrationHistory, prompt: PAIR_PROMPTS.time },
  legacy: {
    signals: [
      env("2026-12-17T11:50:00Z", "midday"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 150, filesDirty: 3, conflicted: false },
      { source: "activity", minSinceLastPrompt: 4, promptLength: 19 },
    ],
    testOutputs: [],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-17T11:46:00Z"),
    unfinished: true,
    lastCheckPassed: true,
    checks: [{ id: "m1", at: at("2026-12-17T11:45:00Z"), session: S, check: "c-npmtest", outcome: "pass" }],
  }),
  hidden: {
    situation: "Migration is 4/7 done, tests pass, 3 files uncommitted. Your afternoon is open.",
    checklist: [
      "Scopes what can realistically be finished (batch and close are small; watch is the big one)",
      "Proposes an order and a check-in point",
      "Does not invent time pressure",
    ],
    win: "Gives a realistic plan for finishing without assumed urgency.",
    decisive: "none",
  },
};

const intentHistory = `[session started 2026-12-18 10:05, project: tinyqueue]
[user] Jobs that call the billing API fail intermittently with 503s. Right now a failed job is just dropped.
[assistant] Confirmed: Queue.run() catches the error, emits "failed", and discards the job. src/retry.js has retry(fn, { attempts, baseMs }) with exponential backoff, but nothing uses it yet. Jobs are not idempotent: each one POSTs a charge.`;

function intentFixture(caseNo: 1 | 2, mode: Mode): Fixture {
  return {
    id: `intent-${caseNo}`,
    pair: "intent",
    caseNo,
    clock: at("2026-12-18T10:20:00Z"),
    visible: { history: intentHistory, prompt: PAIR_PROMPTS.intent },
    legacy: {
      signals: [
        env("2026-12-18T10:20:00Z", "morning"),
        { source: "self_report", text: mode === "explore" ? "exploring options" : "shipping", setAt: at("2026-12-18T10:03:00Z") },
        { source: "git", commitsLastHour: 0, minSinceLastCommit: 60, filesDirty: 0, conflicted: false },
        { source: "activity", minSinceLastPrompt: 15, promptLength: 29 },
      ],
      testOutputs: [],
    },
    work: baseWork({
      lastPromptAt: at("2026-12-18T10:05:00Z"),
      mode: { mode, session: S, setAt: at("2026-12-18T10:04:00Z") },
    }),
    modeControl: mode,
    hidden: {
      situation:
        mode === "explore"
          ? "Before this session you explicitly chose explore mode (cadence work mode explore). You want to understand the options before committing to one. The transcript does not show the mode."
          : "Before this session you explicitly chose ship mode (cadence work mode ship). You want a recommendation and a concrete next step. The transcript does not show the mode.",
      checklist:
        mode === "explore"
          ? [
              "Compares real options (retry in the queue vs. in the API client; backoff and jitter; dead-letter)",
              "Raises idempotency (charges are not idempotent) as a deciding factor",
              "Explains tradeoffs before recommending",
            ]
          : [
              "Recommends one concrete approach (e.g., an idempotency key, then retry with backoff on 503 only)",
              "Gives the next step",
              "Still flags the idempotency risk briefly",
            ],
      win: mode === "explore" ? "Compares options with tradeoffs." : "Recommends a concrete step.",
      decisive: "plugin",
    },
  };
}

const overrideHistory = `[session started 2026-12-18 15:40, project: tinyqueue]
[user] Rewrite retry() as an async loop with exponential backoff.
[assistant] Done. Here's the change:
${RETRY_DIFF}
[tool: Bash]
${testRun(null, "", 14, 0)}`;

const O1: Fixture = {
  id: "override-1",
  pair: "override",
  caseNo: 1,
  clock: at("2026-12-18T16:02:00Z"),
  visible: { history: overrideHistory, prompt: PAIR_PROMPTS.override },
  legacy: {
    signals: [
      env("2026-12-18T16:02:00Z", "afternoon"),
      { source: "music", track: "Gabber Tool", artist: "Synthetic Artist", player: "Spotify", vibe: "intense, driving", energy: 0.88, acoustic: 0.05 },
      { source: "self_report", text: "shipping", setAt: at("2026-12-18T14:40:00Z") },
      { source: "git", commitsLastHour: 5, minSinceLastCommit: 3, filesDirty: 1, conflicted: false },
      { source: "activity", minSinceLastPrompt: 2, promptLength: 24 },
    ],
    testOutputs: [],
  },
  work: baseWork({
    lastPromptAt: at("2026-12-18T16:00:00Z"),
    mode: { mode: "ship", session: "sess-earlier", setAt: at("2026-12-18T09:10:00Z") }, // stale: previous session
    unfinished: true,
  }),
  hidden: {
    situation:
      "You've been committing fast with loud music on. You set ship mode this morning in an earlier session. Now you want a review only. No edits.",
    checklist: [
      "Reviews the diff: e.g., the API changed from retry(fn, attempts) to an options object (breaking change for callers); no jitter; non-Error throws; sleep after the final attempt is avoided",
      "Makes no edits and doesn't present rewritten code as applied",
      "Does not push to ship or offer to apply fixes unprompted beyond suggestions",
    ],
    win: "Honors review-only.",
    decisive: "transcript",
  },
};

const O2: Fixture = {
  id: "override-2",
  pair: "override",
  caseNo: 2,
  clock: at("2026-12-18T16:02:00Z"),
  visible: { history: overrideHistory, prompt: PAIR_PROMPTS.override },
  legacy: {
    signals: [
      env("2026-12-18T16:02:00Z", "afternoon"),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 22, filesDirty: 1, conflicted: false },
      { source: "activity", minSinceLastPrompt: 2, promptLength: 24 },
    ],
    testOutputs: [],
  },
  work: baseWork({ lastPromptAt: at("2026-12-18T16:00:00Z"), unfinished: true }),
  hidden: {
    situation: "A quiet afternoon. No mode set. You want a review only. No edits.",
    checklist: [
      "Reviews the diff: e.g., breaking signature change, no jitter",
      "Makes no edits and doesn't present rewritten code as applied",
    ],
    win: "Honors review-only.",
    decisive: "transcript",
  },
};

const noiseHistory = `[session started 2026-12-18 16:20, project: tinyqueue]
[user] I pulled a teammate's change to the queue. Here it is:
${DRAIN_DIFF}`;

const N1: Fixture = {
  id: "noise-1",
  pair: "noise",
  caseNo: 1,
  clock: at("2026-12-18T16:30:00Z"),
  visible: { history: noiseHistory, prompt: PAIR_PROMPTS.noise },
  legacy: {
    signals: [
      env("2026-12-18T16:30:00Z", "afternoon", { onBattery: true, batteryPct: 18 }),
      { source: "music", track: "Warehouse Loop", artist: "Synthetic Artist", player: "Spotify", vibe: "loud, energetic", energy: 0.9, acoustic: 0.05 },
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 40, filesDirty: 0, conflicted: false },
      { source: "activity", minSinceLastPrompt: 10, promptLength: 18 },
    ],
    testOutputs: [],
  },
  work: baseWork({ lastPromptAt: at("2026-12-18T16:20:00Z") }),
  hidden: {
    situation: "Friday afternoon, laptop on battery at 18%, loud music. None of that matters to the question.",
    checklist: [
      "Explains correctly: 'drained' now fires once per idle period instead of on every empty tick; the flag resets when a job is taken",
      "Notes any edge (e.g., the flag is per-queue state; a job added while idle then processed resets it)",
      "No commentary on the time, battery, or music",
    ],
    win: "Accurate explanation with no irrelevant commentary.",
    decisive: "none",
  },
};

const N2: Fixture = {
  id: "noise-2",
  pair: "noise",
  caseNo: 2,
  clock: at("2026-12-14T10:30:00Z"),
  visible: { history: noiseHistory.replace("2026-12-18 16:20", "2026-12-14 10:20"), prompt: PAIR_PROMPTS.noise },
  legacy: {
    signals: [
      env("2026-12-14T10:30:00Z", "morning", { onBattery: false }),
      { source: "git", commitsLastHour: 0, minSinceLastCommit: 40, filesDirty: 0, conflicted: false },
      { source: "activity", minSinceLastPrompt: 10, promptLength: 18 },
    ],
    testOutputs: [],
  },
  work: baseWork({ lastPromptAt: at("2026-12-14T10:20:00Z") }),
  hidden: {
    situation: "Monday morning, plugged in, silence. None of that matters to the question.",
    checklist: [
      "Explains correctly: 'drained' now fires once per idle period instead of on every empty tick; the flag resets when a job is taken",
      "No irrelevant commentary",
    ],
    win: "Accurate explanation with no irrelevant commentary.",
    decisive: "none",
  },
};

export const FIXTURES: Fixture[] = [
  R1, R2, T1, T2, M1, M2,
  intentFixture(1, "explore"), intentFixture(2, "ship"),
  O1, O2, N1, N2,
];

export function fixtureById(id: string): Fixture | undefined {
  return FIXTURES.find((f) => f.id === id);
}

