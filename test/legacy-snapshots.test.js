// Legacy (control) snapshots: the original Cadence pipeline must stay
// byte-identical while the experimental work profile is developed beside it.
// Captured at 6d982d8 (0.4.0) BEFORE any pipeline change.
//   regenerate deliberately: UPDATE_SNAPSHOTS=1 npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { DEMO_SCENES, composeScene } from "../dist/demo.js";
import { buildReframe, deriveCadence } from "../dist/cadence.js";
import { decideStop } from "../dist/stop.js";
import { refineTests, refineContext } from "../dist/posttool.js";

const FILE = new URL("./snapshots/legacy.json", import.meta.url);
const NOW = Date.UTC(2026, 11, 18, 23, 0, 0);

function capture() {
  const out = {};
  for (const prompt of [undefined, "should I refactor or ship the hotfix?", "Review only. Don't edit.", "Explain this diff."]) {
    for (const id of Object.keys(DEMO_SCENES)) {
      const c = composeScene(DEMO_SCENES[id], prompt, NOW);
      out[`scene:${id}:${prompt ?? "(none)"}`] = { block: c.block, board: c.board, why: c.why };
    }
  }
  out["reframe:all-high"] = buildReframe({ pace: "high", tone: "high", posture: "high", proactivity: "high" });
  out["reframe:neutral"] = buildReframe({ pace: "medium", tone: "medium", posture: "medium", proactivity: "medium" });
  const shipSignals = [{ source: "self_report", text: "shipping", setAt: NOW }];
  out["stop:ship-handoff"] = decideStop(
    { last_assistant_message: "Done. Want me to run the tests next?" },
    shipSignals,
    deriveCadence({ signals: shipSignals, capturedAt: NOW }),
    []
  );
  out["posttool:tests-failing"] = refineTests(undefined, true);
  out["posttool:conflict"] = refineContext(false, true);
  return out;
}

test("legacy snapshots: original Cadence output is unchanged", () => {
  const now = capture();
  if (process.env.UPDATE_SNAPSHOTS === "1" || !existsSync(FILE)) {
    writeFileSync(FILE, JSON.stringify(now, null, 2) + "\n");
  }
  assert.deepEqual(now, JSON.parse(readFileSync(FILE, "utf-8")));
});
