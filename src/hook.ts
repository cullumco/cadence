#!/usr/bin/env node
import { deriveCadenceTraced, buildReframe, loadOverrides, applyOverrides } from "./cadence.js";
import { loadProviders, providerEnabled, isPaused } from "./config.js";
import { collectSignals } from "./envelope.js";
import { render } from "./inject.js";
import { buildTuneEntry, appendTuneEntryBounded } from "./learn.js";
import { debug } from "./debug.js";
import { workProfileActive, onPrompt, hookOutput } from "./work/live.js";
import { recordMusic } from "./providers/music.js";
import type { Signal, UserState, StateWithCadence, ActivitySignal } from "./types.js";

const TOTAL_BUDGET_MS = 1500;

// Claude Code alpha adapter: collect portable Cadence signals, derive the core
// cadence state, then deliver it through UserPromptSubmit.additionalContext.
// Keep Claude-specific payload/output details here so the core stays reusable.

// Claude Code writes a JSON payload to stdin; it includes `cwd` (the project
// dir). We read it so the git provider inspects the RIGHT repo, not wherever
// the hook binary happens to live.
async function readStdin(): Promise<{ cwd?: string; prompt?: string; session_id?: string }> {
  if (process.stdin.isTTY) return {};
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw) as { cwd?: string; prompt?: string; session_id?: string };
  } catch {
    return {};
  }
}

// Signal collection lives in envelope.ts — the shared seam every surface
// (hook, CLI preview, MCP server) reads through, so they can't drift apart.

async function main() {
  // Paused = the user asked for silence. Check FIRST: no signals read, no
  // subprocesses spawned, nothing injected. `cadence resume` turns it back on.
  if (await isPaused()) process.exit(0);

  const input = await readStdin();
  const { cwd, prompt, session_id } = input;
  const projectDir = cwd ?? process.cwd();

  // Experimental work profile (opt-in): its own minimal path. None of the
  // legacy collectors below run, and nothing about autonomy is ever said.
  if (await workProfileActive()) {
    const block = await Promise.race([
      onPrompt(input).catch(() => ""),
      new Promise<string>((r) => setTimeout(() => r(""), TOTAL_BUDGET_MS).unref()),
    ]);
    if (!block) process.exit(0);
    process.stdout.write(hookOutput("UserPromptSubmit", block), () => process.exit(0));
    return;
  }

  // Pins + the opt-in registry are tiny local reads; load them first so signal
  // collection knows which opt-in providers to run, then race only the
  // subprocess-heavy collection against the budget. cwd scopes project pins.
  const [overrides, providers] = await Promise.all([loadOverrides(projectDir), loadProviders()]);
  const signals = await Promise.race<Signal[]>([
    collectSignals(projectDir, prompt, providers),
    // unref: the losing timer must not hold the process open after the
    // race settles — Claude Code waits on our EXIT, not our output.
    new Promise<Signal[]>((resolve) =>
      setTimeout(() => {
        debug("hook", `signal collection exceeded ${TOTAL_BUDGET_MS}ms budget — injecting without signals`);
        resolve([]);
      }, TOTAL_BUDGET_MS).unref()
    ),
  ]);

  // Session history: log what's playing from the signal we already have (no
  // second probe). Bounded + fail-silent so it never delays the prompt.
  const music = signals.find((s) => s.source === "music");
  await Promise.race([
    recordMusic(
      music?.source === "music" && music.track
        ? { track: music.track, artist: music.artist ?? "", player: music.player ?? "" }
        : null
    ).catch(() => {}),
    new Promise<void>((r) => setTimeout(r, 250).unref()),
  ]);

  // Nothing to say: no signals AND no pinned dials.
  const silent = signals.length === 0 && Object.keys(overrides).length === 0;

  const state: UserState = { signals, capturedAt: Date.now() };
  const { cadence: inferred, nudges } = deriveCadenceTraced(state);
  const { cadence, pinned } = applyOverrides(inferred, overrides);

  // Opt-in tune log: one derived-features record per prompt (lengths, intent
  // enum, cue classes — never text). Silent exits log too (injected:false) so
  // the NEXT prompt's features can still pair with this one. Bounded by a
  // 250ms race and fail-silent inside, so output and exit are byte-identical
  // with tuning on or off.
  if (prompt != null && providerEnabled(providers, "tuning")) {
    const activity = signals.find((s): s is ActivitySignal => s.source === "activity");
    await appendTuneEntryBounded(
      buildTuneEntry({
        prompt,
        ...(session_id != null ? { session: session_id } : {}),
        emitted: cadence,
        pinned,
        nudges,
        injected: !silent,
        // from the activity signal, which read lastPromptAt BEFORE updating it
        // (re-reading activity.json here would just see our own write).
        ...(activity?.minSinceLastPrompt != null ? { gapMin: activity.minSinceLastPrompt } : {}),
      })
    );
  }

  if (silent) process.exit(0);

  const reframe = buildReframe(cadence);
  const stateWithCadence: StateWithCadence = { ...state, cadence, pinned, reframe };
  const block = render(stateWithCadence);

  // Exit in the write callback (stdout to a pipe can flush async): a straggling
  // provider subprocess must never keep the user's prompt waiting on our exit.
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: block,
      },
    }),
    () => process.exit(0)
  );
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`cadence: ${msg}\n`);
  process.exit(0);
});
