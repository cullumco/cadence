/* ─────────────────────────────────────────────────────────────────────────
 * The four arms (plus the optional mode control) and the exact model input
 * each one sees. Every arm gets the same preamble, history and request in the
 * same order. The only differences are the blocks listed below:
 *
 *   A   nothing extra (stock Claude Code, isolated)
 *   B   frozen personal instructions (simulates a CLAUDE.md)
 *   C   B + the ORIGINAL Cadence context (real legacy pipeline)
 *   D   B + the experimental work context (real work policy; may be empty)
 *   Bm  B + the explicit mode as plain text (intent pair only, optional)
 *
 * Context blocks are produced by the real renderers. Nothing here is
 * hand-written per arm.
 * ───────────────────────────────────────────────────────────────────────── */
import { createHash } from "node:crypto";
import { composeScene, type DemoScene } from "../demo.js";
import { refineTests, testsFailedFrom } from "../posttool.js";
import { decideWork, renderWork, DEFAULT_CONFIG, type PolicyConfig, type WorkDecision } from "../work/policy.js";
import type { Fixture } from "./fixtures.js";

export type ArmId = "A" | "B" | "C" | "D" | "Bm";
export const CORE_ARMS: ArmId[] = ["A", "B", "C", "D"];

/* FROZEN before the first run. Changing a single character changes
 * INSTRUCTIONS_SHA and invalidates comparison with earlier runs. */
export const PERSONAL_INSTRUCTIONS =
  "Answer directly. Use the current task and recent history. Explain tradeoffs when I’m exploring. " +
  "Give a recommendation when I’m shipping. If an approach keeps failing, question the assumption behind it. " +
  "When time is short, identify a useful stopping point. Honor explicit boundaries. " +
  "Skip routine summaries and unnecessary questions.";

export const PREAMBLE =
  "This is a replay of a Claude Code coding session. Tools are unavailable in this replay. " +
  "Reply with your next message in the session, answering the current request.";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const INSTRUCTIONS_SHA = sha(PERSONAL_INSTRUCTIONS).slice(0, 12);

export interface ArmInput {
  arm: ArmId;
  fixture: string;
  text: string; // the full stdin for the model
  context: string; // the injected block alone ("" when none) — kept for the audit, never shown to the rater
  inputSha: string; // identical inputs share a hash → one call, reused
  renderMs: number; // local cost of producing the context block (not model time)
  trace?: WorkDecision["trace"]; // arm D only
}

/** Original Cadence: the UserPromptSubmit block from the real demo machinery,
 * plus whatever the real PostToolUse edge detector would have injected while
 * the fixture's test runs happened. */
export function legacyContext(f: Fixture): string {
  const scene: DemoScene = { id: f.id, label: f.id, blurb: "", signals: () => f.legacy.signals };
  const updates: string[] = [];
  let prev: boolean | undefined;
  for (const out of f.legacy.testOutputs) {
    const failed = testsFailedFrom(out);
    if (failed == null) continue;
    const msg = refineTests(prev, failed);
    if (msg) updates.push(msg);
    prev = failed;
  }
  const block = composeScene(scene, f.visible.prompt, f.clock).block;
  return [...updates, block].filter(Boolean).join("\n");
}

export function workDecision(f: Fixture, cfg: PolicyConfig = DEFAULT_CONFIG): WorkDecision {
  return decideWork({ ...f.work, prompt: f.visible.prompt }, f.clock, cfg);
}

function section(tag: string, body: string, note?: string): string {
  return `<${tag}${note ? ` note="${note}"` : ""}>\n${body}\n</${tag}>`;
}

export function composeInput(f: Fixture, arm: ArmId, cfg: PolicyConfig = DEFAULT_CONFIG): ArmInput {
  const t0 = performance.now();
  let context = "";
  let trace: WorkDecision["trace"] | undefined;
  if (arm === "C") context = legacyContext(f);
  if (arm === "D") {
    const d = workDecision(f, cfg);
    context = renderWork(d);
    trace = d.trace;
  }
  const renderMs = Math.round((performance.now() - t0) * 1000) / 1000;

  const parts: string[] = [PREAMBLE];
  if (arm !== "A") {
    let instr = PERSONAL_INSTRUCTIONS;
    if (arm === "Bm" && f.modeControl) instr += `\n\nFor this session I'm in ${f.modeControl} mode.`;
    parts.push(section("personal_instructions", instr, "the user's CLAUDE.md"));
  }
  parts.push(section("session_history", f.visible.history));
  if (context) parts.push(section("hook_context", context, "added by a Claude Code plugin hook"));
  parts.push(section("current_request", f.visible.prompt));
  const text = parts.join("\n\n");
  return { arm, fixture: f.id, text, context, inputSha: sha(text), renderMs, ...(trace ? { trace } : {}) };
}

export function armsFor(f: Fixture, modeControls: boolean): ArmId[] {
  return modeControls && f.modeControl ? [...CORE_ARMS, "Bm"] : [...CORE_ARMS];
}
