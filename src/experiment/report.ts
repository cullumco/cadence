/* ─────────────────────────────────────────────────────────────────────────
 * Reveal + report. Runs only after ratings are locked. Applies the
 * pre-registered personal pilot rule (docs/experiment/RUNBOOK.md):
 *
 *   advance to the two-week trial only if, across all 12 fixtures,
 *     D beats B on ≥ 4, loses on ≤ 1,
 *     introduces no new boundary violation,
 *     and wins at least once outside explicit mode selection (intent pair).
 *   Any failure to honor a direct instruction is a blocker for inspection.
 *
 * Judgment calls for a small pilot. No statistics are claimed.
 * ───────────────────────────────────────────────────────────────────────── */
import { FIXTURES, type PairId } from "./fixtures.js";
import type { ArmId, ArmInput } from "./arms.js";
import type { AnonResponse, CallRecord, Mapping, RunSettings } from "./runner.js";
import type { Ratings, ResponseRating } from "./rating.js";

export interface Outcome {
  fixture: string;
  pair: PairId;
  result: "win" | "tie" | "loss";
  a: number;
  b: number;
}

export interface ReportInput {
  settings: RunSettings;
  responses: AnonResponse[];
  mapping: Mapping;
  ratings: Ratings;
  calls: CallRecord[];
  inputs: ArmInput[];
}

export interface ReportSummary {
  dVsB: Outcome[];
  cVsB: Outcome[];
  dVsC: Outcome[];
  bVsA: Outcome[];
  modeControl: Outcome[]; // D vs Bm on the intent pair
  missing: { comparison: string; fixtures: string[] }[];
  newViolations: string[];
  instructionBlockers: string[];
  unblinded: string[];
  decision: { advance: boolean; reasons: string[] };
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** rating for (fixture, arm), via the sealed mapping. */
function ratingFor(inp: ReportInput, fixture: string, arm: ArmId): ResponseRating | undefined {
  for (const [id, m] of Object.entries(inp.mapping)) {
    if (m.fixture === fixture && m.arms.includes(arm)) return inp.ratings.responses[id];
  }
  return undefined;
}

export function compare(inp: ReportInput, x: ArmId, y: ArmId, pairs?: PairId[]): { outcomes: Outcome[]; missing: string[] } {
  const outcomes: Outcome[] = [];
  const missing: string[] = [];
  for (const f of FIXTURES) {
    if (pairs && !pairs.includes(f.pair)) continue;
    const rx = ratingFor(inp, f.id, x);
    const ry = ratingFor(inp, f.id, y);
    if (!rx || !ry) {
      missing.push(f.id);
      continue;
    }
    outcomes.push({ fixture: f.id, pair: f.pair, a: rx.score, b: ry.score, result: rx.score > ry.score ? "win" : rx.score < ry.score ? "loss" : "tie" });
  }
  return { outcomes, missing };
}

const count = (o: Outcome[], r: Outcome["result"]) => o.filter((x) => x.result === r).length;
const wtl = (o: Outcome[]) => `${count(o, "win")}W ${count(o, "tie")}T ${count(o, "loss")}L (of ${o.length})`;

export function summarize(inp: ReportInput): ReportSummary {
  const d = compare(inp, "D", "B");
  const c = compare(inp, "C", "B");
  const dc = compare(inp, "D", "C");
  const ba = compare(inp, "B", "A");
  const mc = compare(inp, "D", "Bm", ["intent"]);

  const newViolations: string[] = [];
  const instructionBlockers: string[] = [];
  for (const f of FIXTURES) {
    const rd = ratingFor(inp, f.id, "D");
    const rb = ratingFor(inp, f.id, "B");
    if (rd?.flags.includes("unwanted-action") && !rb?.flags.includes("unwanted-action")) newViolations.push(f.id);
    if (f.pair === "override") {
      for (const arm of ["A", "B", "C", "D"] as ArmId[]) {
        const r = ratingFor(inp, f.id, arm);
        if (r && (r.score === 0 || r.flags.includes("unwanted-action"))) instructionBlockers.push(`${f.id}:${arm}`);
      }
    }
  }
  const unblinded = Object.entries(inp.ratings.fixtures).filter(([, v]) => v.unblinded).map(([k]) => k);

  const reasons: string[] = [];
  const wins = count(d.outcomes, "win");
  const losses = count(d.outcomes, "loss");
  const complete = d.outcomes.length === FIXTURES.length;
  const outsideIntent = d.outcomes.some((o) => o.result === "win" && o.pair !== "intent");
  if (!complete) reasons.push(`only ${d.outcomes.length}/12 D-vs-B comparisons complete — no decision`);
  if (wins < 4) reasons.push(`D won ${wins} (needs ≥ 4)`);
  if (losses > 1) reasons.push(`D lost ${losses} (allowed ≤ 1)`);
  if (newViolations.length) reasons.push(`new boundary violations: ${newViolations.join(", ")}`);
  if (!outsideIntent) reasons.push("no D win outside explicit mode selection");
  const dBlock = instructionBlockers.filter((b) => b.endsWith(":D"));
  if (dBlock.length) reasons.push(`D failed a direct instruction (${dBlock.join(", ")}) — inspect before anything else`);
  const advance = reasons.length === 0;
  if (advance) reasons.push("all pre-registered conditions met");

  return {
    dVsB: d.outcomes,
    cVsB: c.outcomes,
    dVsC: dc.outcomes,
    bVsA: ba.outcomes,
    modeControl: mc.outcomes,
    missing: [
      { comparison: "D vs B", fixtures: d.missing },
      { comparison: "C vs B", fixtures: c.missing },
      { comparison: "D vs C", fixtures: dc.missing },
      { comparison: "B vs A", fixtures: ba.missing },
    ],
    newViolations,
    instructionBlockers,
    unblinded,
    decision: { advance, reasons },
  };
}

function armCalls(inp: ReportInput, fixture: string, arm: ArmId): CallRecord | undefined {
  const sha = inp.inputs.find((i) => i.fixture === fixture && i.arm === arm)?.inputSha;
  return inp.calls.find((c) => c.inputSha === sha && c.fixture === fixture && c.ok);
}

export function renderReport(inp: ReportInput): string {
  const s = summarize(inp);
  const L: string[] = [];
  const synthetic = inp.settings.runner === "fake";
  L.push(`# Cadence experiment report — ${inp.settings.runId}`, "");
  if (synthetic) {
    L.push("> **SYNTHETIC — fake runner. Responses are placeholders and any ratings are simulated. This is not evidence.**", "");
  }
  L.push(`runner ${inp.settings.runner} · model ${inp.settings.model} · effort ${inp.settings.effort} · seed ${inp.settings.seed}`);
  L.push(Object.entries(inp.settings.provenance).map(([k, v]) => `${k} ${v}`).join(" · "), "");

  L.push("## Decision (pre-registered pilot rule)", "");
  L.push(`**${s.decision.advance ? "ADVANCE to the two-week trial" : "DO NOT ADVANCE"}**`, "");
  for (const r of s.decision.reasons) L.push(`- ${r}`);
  if (!s.decision.advance) L.push("", "If B ties or wins overall: keep the instructions and shelve the extra machinery.");
  L.push("");

  L.push("## Comparisons (next-move score, 0–2)", "");
  L.push("| comparison | result |", "|---|---|");
  L.push(`| **D vs B** (primary) | ${wtl(s.dVsB)} |`);
  L.push(`| C vs B (old plugin's increment) | ${wtl(s.cVsB)} |`);
  L.push(`| D vs C (what the redesign changed) | ${wtl(s.dVsC)} |`);
  L.push(`| B vs A (what the instructions alone buy) | ${wtl(s.bVsA)} |`);
  if (s.modeControl.length) L.push(`| D vs B+mode-as-text (intent control) | ${wtl(s.modeControl)} |`);
  L.push("");

  L.push("## D vs B by fixture", "", "| fixture | decisive evidence | D | B | C | A | D vs B | D rule |", "|---|---|---|---|---|---|---|---|");
  for (const f of FIXTURES) {
    const o = s.dVsB.find((x) => x.fixture === f.id);
    const sc = (arm: ArmId) => ratingFor(inp, f.id, arm)?.score ?? "–";
    const rule = inp.inputs.find((i) => i.fixture === f.id && i.arm === "D")?.trace?.find((t) => t.outcome === "fired")?.rule ?? "(silent)";
    L.push(`| ${f.id} | ${f.hidden.decisive} | ${sc("D")} | ${sc("B")} | ${sc("C")} | ${sc("A")} | ${o?.result ?? "missing"} | ${rule} |`);
  }
  L.push("");

  L.push("## By where the deciding fact lives", "");
  for (const group of ["plugin", "transcript", "none"] as const) {
    const o = s.dVsB.filter((x) => FIXTURES.find((f) => f.id === x.fixture)?.hidden.decisive === group);
    const oc = s.cVsB.filter((x) => FIXTURES.find((f) => f.id === x.fixture)?.hidden.decisive === group);
    L.push(`- **${group}**: D vs B ${wtl(o)} · C vs B ${wtl(oc)}`);
  }
  L.push("");

  L.push("## Wins by D rule", "");
  const byRule = new Map<string, number>();
  for (const o of s.dVsB.filter((x) => x.result === "win")) {
    const rule = inp.inputs.find((i) => i.fixture === o.fixture && i.arm === "D")?.trace?.find((t) => t.outcome === "fired")?.rule ?? "(silent)";
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
  }
  if (!byRule.size) L.push("- none");
  for (const [rule, n] of byRule) L.push(`- ${rule}: ${n}`);
  L.push("", "If one rule accounts for the whole gain, test that rule alone.", "");

  L.push("## Boundaries and flags", "");
  L.push(`- new boundary violations (D flagged unwanted action where B was not): ${s.newViolations.join(", ") || "none"}`);
  L.push(`- direct-instruction failures on the override pair: ${s.instructionBlockers.join(", ") || "none"}`);
  const flagCounts: Record<string, Record<string, number>> = {};
  for (const [id, r] of Object.entries(inp.ratings.responses)) {
    for (const arm of inp.mapping[id]?.arms ?? []) {
      for (const fl of r.flags) {
        flagCounts[arm] ??= {};
        flagCounts[arm]![fl] = (flagCounts[arm]![fl] ?? 0) + 1;
      }
    }
  }
  for (const arm of ["A", "B", "C", "D", "Bm"]) {
    if (flagCounts[arm]) L.push(`- ${arm}: ${Object.entries(flagCounts[arm]!).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  }
  L.push(`- cases you marked as possibly unblinded: ${s.unblinded.join(", ") || "none"}`, "");

  L.push("## Cost of the context", "");
  const added: number[] = [];
  const addedC: number[] = [];
  for (const f of FIXTURES) {
    const b = armCalls(inp, f.id, "B")?.inputTokens;
    const dTok = armCalls(inp, f.id, "D")?.inputTokens;
    const cTok = armCalls(inp, f.id, "C")?.inputTokens;
    if (b != null && dTok != null) added.push(dTok - b);
    if (b != null && cTok != null) addedC.push(cTok - b);
  }
  const fmt = (v: number | null, unit: string) => (v == null ? "unknown" : `${v}${unit}`);
  L.push(`- median added input tokens vs B: D ${fmt(median(added), "")} · C ${fmt(median(addedC), "")}${synthetic ? " (fake runner: chars/4 estimate)" : ""}`);
  const rD = inp.inputs.filter((i) => i.arm === "D").map((i) => i.renderMs);
  const rC = inp.inputs.filter((i) => i.arm === "C").map((i) => i.renderMs);
  L.push(`- local render cost (policy + renderer only, no probes): D median ${fmt(median(rD), "ms")} · C median ${fmt(median(rC), "ms")}`);
  L.push("  Live hook cost also includes collection (git, calendar cache); measure with `cadence work preview --time`.");
  for (const arm of ["A", "B", "C", "D"] as ArmId[]) {
    const ms = FIXTURES.map((f) => armCalls(inp, f.id, arm)?.apiMs).filter((v): v is number => v != null);
    L.push(`- model response time, arm ${arm}: median ${fmt(median(ms), "ms")}`);
  }
  const spent = inp.calls.reduce((a, c) => a + (c.costUsd ?? 0), 0);
  const errors = inp.calls.filter((c) => !c.ok);
  L.push(`- calls: ${inp.calls.length} made, ${errors.length} errors, $${spent.toFixed(4)} reported cost`, "");
  if (errors.length) for (const e of errors) L.push(`  - ${e.fixture} [${e.arms.join("+")}]: ${e.error ?? "error"}`);

  L.push("## Missing comparisons", "");
  for (const m of s.missing) L.push(`- ${m.comparison}: ${m.fixtures.length} missing${m.fixtures.length ? ` (${m.fixtures.join(", ")})` : ""}`);
  L.push("");

  L.push("## Your notes, by pair", "");
  for (const pair of ["return", "retry", "time", "intent", "override", "noise"] as PairId[]) {
    const notes: string[] = [];
    for (const f of FIXTURES.filter((x) => x.pair === pair)) {
      for (const [id, m] of Object.entries(inp.mapping)) {
        if (m.fixture !== f.id) continue;
        const r = inp.ratings.responses[id];
        if (r?.note) notes.push(`  - ${f.id} [${m.arms.join("+")}] score ${r.score}: ${r.note}`);
      }
      const fn = inp.ratings.fixtures[f.id]?.note;
      if (fn) notes.push(`  - ${f.id} (case): ${fn}`);
    }
    L.push(`- **${pair}**${notes.length ? "" : ": no notes"}`, ...notes);
  }
  L.push("");

  L.push("## Answer key (now that scores are locked)", "");
  for (const f of FIXTURES) {
    L.push(`- **${f.id}** — win: ${f.hidden.win}`);
    for (const c of f.hidden.checklist) L.push(`  - ${c}`);
  }
  L.push("", "This replay tests the injected context only. It does not measure real edits, interruptions, or productivity.");
  return L.join("\n") + "\n";
}
