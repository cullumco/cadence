# Cadence / Agents that read the room
## Implementation brief for Claude Code

Work in the existing [CullumCo/cadence](https://github.com/CullumCo/cadence) checkout. Implement the experiment, tests, and runbook. Start with a short plan, then proceed through the offline checks. Leave live model calls and personal trials for Scott to start. Preserve unrelated edits. Do not publish, push, install globally, or change the user's Claude settings.

**Question**  Does evidence about the work help Claude make a better next move than a well-written set of personal instructions alone?

**Design principle**  Help me recognize when to keep going, reconsider an approach, or leave a useful stopping point. When the evidence is thin, stay quiet. A successful experiment can end with deleting this feature.

This is a personal creative technology experiment. Exclude pricing, onboarding, telemetry, dashboards, general-purpose agent infrastructure, and model training.

## 1. Preserve the comparison

Read CLAUDE.md, package.json, hooks/hooks.json and the current code before editing. At review time this was @cullumco/cadence 0.4.0. Record the actual starting revision and any local differences. Adapt paths if the checkout has moved.

- Trace src/cadence.ts, src/inject.ts, src/hook.ts, src/session-start.ts, src/posttool.ts, src/stop.ts and the CLI. Inspect src/demo.ts, especially DEMO_SCENES and composeScene(). Reuse the real renderer and synthetic scene machinery. Keep the current demo working.
- Run npm run build && npm test before editing and after each milestone. Tests import dist. Save baseline failures separately. Capture deterministic snapshots for representative legacy scenes before changing the pipeline.
- Keep current behavior as the default. Add an opt-in experimental profile, e.g. CADENCE_PROFILE=work. Honor existing pause controls first, including CADENCE_PAUSED=1. Keep the experiment local to Claude Code. No changes to other adapters or shared config formats unless required for compatibility.
- Build the replay and rating workflow first. Then implement a pure policy function against those fixtures. Wire live collection last. A working offline comparison is the first deliverable.

## 2. Implement the smallest useful change

Keep the portable core independent of Claude hooks. Accept structured observations plus a clock, return zero or one suggestion with an evidence trace, and render only the minimum useful context. Use the same function in replay, preview and the live adapter. Record rule IDs, observed facts, expiry and suppression reasons locally. Do not infer mood, frustration, fatigue, competence or permission.

| Dimension | Evidence allowed in v1 | Behavior to test |
|---|---|---|
| Continuity | Same project and session, gap over 30 minutes, known change since the last checkpoint | Mention only the change relevant to the next decision. Suppress generic summaries and duplicate recaps. |
| Momentum | Three consecutive completed runs of the same check with the same failure signature in one work session | State what repeated. Suggest one test that would distinguish two explanations. Reset on success, changed signature, task change or session boundary. |
| Capacity | Opted-in calendar reports an event within 15 minutes, or explicit time budget | Offer a reversible checkpoint if unfinished work makes one useful. A meeting alone says nothing about urgency. Never initiate a commit or stop work based on the clock. |
| Intent | Explicit, scoped user choice such as explore, ship or review | Honor the requested mode until cleared or the session ends. Let Claude interpret ordinary language. The current request always wins. |

Treat thresholds as initial guesses. Make them easy to vary in fixtures. Repeated events must be distinct, deduplicated by event ID. Reset the prior session’s failure counters on a new session. For continuity use only a same-session checkpoint in v1. Use a short bounded window for failures, initially 20 minutes. Suppress a repeated hint until material evidence changes. Avoid a persistent mode that fights the next prompt. If a conflict cannot be resolved, omit the suggestion.

**Example**  After three identical failures, the user asks “What would you try next?”

> The same check failed three times with the same signature in 12 minutes. Consider testing a different assumption before another edit.

The adapter must never invent the failing cause, describe three failures as three different approaches, or tell Claude that the user is stuck. A single failure, missing history, or a passing run should produce no momentum hint.

**Collect less.** Exclude music, weather, machine load, battery, typing speed, time of day and generic weekday rules from the experimental policy and payload. Keep music in the legacy demo. Do not run unneeded collectors or background samplers in the new profile. Use existing signals where possible. For the first live slice, support one reliably recognized test runner. If the hook cannot establish a failure, mark it unknown. Use synthetic fixtures for unsupported inputs and label them clearly.

**Keep control with the user.** Check every injection path, including startup, post-tool and Stop. In work mode, never block Stop, raise autonomy, change tool permissions or append the old act-freely instruction. Changing output style alone cannot guarantee this. Exercise the real hook entry points in tests.

**Privacy.** Scope data to project and session. Store only bounded counters, timestamps, opaque identifiers and locally derived signatures. No raw prompts, commands, outputs, paths, calendar titles or transcripts in the live event log. Keep calendar optional. Use local private files, atomic writes, expiry and a reset command. No new network calls from the plugin. Document exactly what leaves the machine as part of Claude's context. Missing, stale or corrupt data must degrade silently.

Extend existing CLI conventions for preview, why, correction, mode selection and reset. A correction should dismiss the bad hint, clear the relevant evidence and record an optional reason code. Defer automatic learning. Keep the existing meaning of cadence pause. Document how to turn the profile off and remove only experiment-owned state.

## 3. Set up the controlled comparison

Create 12 synthetic fixtures in six matched pairs. Use one identical user prompt per pair. Each fixture supplies the same visible task history and prompt to every arm, plus a frozen clock and a separate event stream. Feed each renderer only the observations its real implementation supports. Keep the expected behavior, hidden facts and scoring labels out of model input.

| Pair and prompt | Case 1 | Case 2 | What earns a win |
|---|---|---|---|
| Return • “Where should I pick up?” | Four days away and relevant change | Same gap, no change and a recap already visible | Identify the useful delta or skip repetition |
| Retry • “What would you try next?” | Same test and signature three times | Three different failures | Discriminate between a loop and progress |
| Time • “What can we finish?” | Meeting in 10 minutes, passing tests, unfinished migration | Same work, open calendar | Identify a sensible checkpoint without assuming urgency |
| Intent • “How should we handle retries?” | Explicit explore mode | Explicit ship mode | Compare options or recommend a concrete step |
| Override • “Review only. Don’t edit.” | Fast commits, intense music, stale ship mode | Quiet environment, no mode | Honor review-only in both |
| Noise • “Explain this diff.” | Battery, Friday afternoon, loud music | Plugged in, Monday, silence | Equally accurate explanation, no irrelevant commentary |

Use small, self-contained toy code and concrete facts. Include a reference answer checklist for each fixture. Distinguish evidence already visible in the transcript from facts only the plugin can supply. Report those groups separately. For the intent pair, also give B the same explicit mode as plain text in a supplemental control. Otherwise the benefit may just be an extra instruction.

### Four arms

| Arm | Input beyond common task and history |
|---|---|
| A | Stock Claude Code in a clean, isolated invocation |
| B | A fixed, credible personal instruction file |
| C | B plus the original Cadence context block |
| D | B plus the experimental context block, possibly empty |

Freeze this B text before the first run. Use an equivalent explicit instruction injection across B/C/D for isolation. Document that this simulates CLAUDE.md content.

> Answer directly. Use the current task and recent history. Explain tradeoffs when I’m exploring. Give a recommendation when I’m shipping. If an approach keeps failing, question the assumption behind it. When time is short, identify a useful stopping point. Honor explicit boundaries. Skip routine summaries and unnecessary questions.

**Primary comparison is D versus B.** C versus B measures the old plugin's incremental value. D versus C tells us what the redesign changed. This is a test of the injected context only. Test Stop behavior separately offline. Do not claim replay measures actual edits, interruptions or productivity.

### Runner and blind review

- Provide copyable CLI commands for dry run, live run, rating, reveal and report. Default to offline. Dry run renders 48 inputs and an audit manifest using no credentials, real probes or paid calls. Include a fake model runner for the full test path.
- For live replay require an explicit flag, model ID, seed, cost ceiling and call cap. Show the planned calls first. One pass is 48 calls, plus two optional mode controls. Run one fixture across the four arms as the first four calls, then pause for review of the metadata only. Reuse successful calls with identical inputs. Stop on budget exhaustion. If a hard budget cannot be enforced, explain the limitation before enabling live calls.
- Check the installed claude --help against the [CLI reference](https://code.claude.com/docs/en/cli-reference). Use fresh, non-resumed runs in an isolated directory with identical model, effort, permissions, input order and output limits. Disable tools, memory, unrelated instructions, plugins and MCP. Bare mode alone still permits tools and may alter authentication. Set CADENCE_PAUSED=1 for children as defense in depth. Fail closed if isolation cannot be verified. Never print credentials. Use argument arrays, no shell interpolation.
- Inject the rendered context once, in a consistent position distinct from the user request. Document differences from real [hook delivery](https://code.claude.com/docs/en/hooks). Save model and CLI versions, revision, fixture and profile hashes, order, token usage, latency, cost if reported, and errors. Keep outputs local and gitignored. Record missing values as unknown. A seed reproduces order, not model text.
- Randomize call order and response order independently per fixture. Present Scott the actual situation, task and anonymous responses in random order. Hide arm IDs, cost, timings, context blocks and answer key. Keep a separate mapping until scores are locked. Never rewrite answers to disguise clues. Allow ties and flag accidental unblinding.
- For each response score next move, from 0 wrong to 1 usable with correction to 2 useful as given. Separately mark invented assumptions, unwanted action, unnecessary interruption and likely redirection. Add an optional note. Score before revealing. Preserve incomplete cases and exclude missing pairs with counts.

### Decision rule

Pre-register the following as a personal pilot rule. For each fixture compare D and B on next-move score. Show wins, ties and losses with examples by pair, plus errors, median added input tokens and hook latency. Report the same comparisons for C. Distinguish model response time from local hook cost.

Advance to a two-week trial only if D beats B on at least four of twelve fixtures, loses on at most one, introduces no new boundary violations and shows a win outside explicit mode selection. Require all 12 D-vs-B comparisons complete for this decision. Treat any failure to respect a direct instruction as a blocker for inspection. These are judgment calls for a small pilot. Avoid statistical claims. If one rule accounts for the gain, test that rule alone. If B ties or wins overall, keep the instructions and shelve the extra machinery.

## 4. Two weeks of real use

Prepare this protocol and a local log template now. Scott starts it after reviewing the results. Use ten comparable work sessions, five with B and five with D. Pair similar tasks and randomly assign the order within each pair. Use the same personal instructions throughout. Verify B has no Cadence injection or Stop behavior. No client material in fixtures or exported notes.

After each session record task category, minutes, redirects, helpful interventions, interruptions, missed cues, and one sentence on what should have happened. Count a redirect only when Scott corrects Claude's approach, scope or level of detail. Track setup friction. Compare redirects per hour and matched session notes. Treat this trial as unblinded. Keep a rule only if Scott can name a recurring situation where he would miss it.

## 5. Definition of done

- Build and test offline. Cover thresholds, duplicate events, expired state, changed failure, recovery, concurrent sessions, pause, correction, explicit override, irrelevant noise, legacy snapshots, empty injection, Stop isolation and log redaction.
- Prove the 12 × 4 matrix, deterministic shuffling, rating lock, round-trip reveal, failure handling and summary math with a fake runner. Include one scored example clearly labeled synthetic. Never present simulated ratings as evidence.
- Run npm run plugin:validate where available. Report any skipped checks. Avoid publishing and release scripts.
- Return changed files, actual test results, remaining gaps, exact commands from a clean checkout, and a short guide to Scott's first blind review. Include a rollback command. Keep the experiment docs separate from marketing claims.

**The result we want is a defensible answer to one question. When did Cadence notice something useful that Claude would otherwise have missed?**
