# Cadence work-profile experiment: assessment

Research notes, not product copy. Written before the first live run, on branch
`experiment/work-profile`.

**Question.** Does evidence about how someone is working help Claude make better
decisions than a well-written set of personal instructions alone?

## 0. Starting point

| | |
|---|---|
| Starting revision | `6d982d8` on `main` (`@cullumco/cadence` 0.4.0 + the brief) |
| Local differences | none: fresh clone, no uncommitted work to preserve |
| Baseline before any edit | `npm run build && npm test`: 216 tests, 212 pass, 4 skipped (macOS-only), 0 fail |
| Claude Code checked | `claude --help` from 2.1.353 (flags used by the runner are listed in `src/experiment/runner.ts`, `REQUIRED_FLAGS`) |

`docs/experiment/baseline-test-results.txt` was captured right after the legacy
snapshot test was added, so it shows 217 tests (213 pass). The extra test is the
snapshot test itself.

## 1. Audit of the existing architecture

The pipeline is `providers → deriveCadenceTraced → buildReframe → render`. Four
Claude Code hooks deliver it: SessionStart (user greeting), UserPromptSubmit (the
`<user_state>` block), PostToolUse (conflict, thrash and tests-failing edges),
and Stop (blocks soft handoffs). The code is careful: providers never throw,
hooks run on a budget, pause is checked first, rule ids are traceable, and
tests run the real binaries with an isolated HOME. The experiment reuses all of
that.

The audit found these issues that bear on the research question:

1. **The original plugin is almost never silent.** The environment signal (time
   of day) is always present, so every prompt gets a block of about 150 tokens:
   signals, four dials and a reframe. Silence is designed in but rarely
   reached. Thin evidence still speaks.
2. **Inferred signals do raise autonomy in the text Claude reads.** CLAUDE.md
   says inferred proactivity never grants *Stop* authority, and that holds. But
   `git.streak` (3+ commits/hr), `intent.ship` (phrases such as "let's go") and
   `env.focus` all set `proactivity=high`. That makes the reframe tell Claude to
   "act without stopping to check in". So ambient inference changes how much
   Claude acts on its own, which the brief rules out. Fixture `override-1` puts
   exactly this in front of arm C.
3. **A self-report lives across sessions.** It has a 2-hour TTL with no session
   scope. A "shipping" report from an earlier session still frames a later
   "Review only" request.
4. **The Stop hook changes behavior, not just context.** Under a ship
   self-report or a pin, it forces Claude to keep going. That is a real
   increase in autonomy. It is correctly gated, but it has no place in a
   profile that may not raise autonomy.
5. **The PostToolUse test detection is broad.** `testsFailedFrom` reads any
   runner's output, treats a bare `FAIL` anywhere as a failure and a bare `ok`
   as a pass, and fires on the *first* failure ("read the cadence as debug
   now"). The brief wants a single failure to produce nothing.
6. **State writes are not atomic.** `workstate.json` and `activity.json` are
   overwritten in place, so concurrent sessions can race. Reads degrade
   silently, so the effect is a lost update, not a crash.
7. **Privacy is mostly good, with exceptions.** The tune log is
   derived-features-only. But the music log keeps track names, `workstate.json`
   is keyed by the raw session id, and MusicBrainz is called without opt-in (a
   documented, deliberate choice). The legacy profile is unchanged: it is the
   control.

## 2. What Claude Code already does natively

Research on 2026-12-19 against the installed 2.1.353 CLI and current docs.

| Cadence idea | Native capability | Overlap |
|---|---|---|
| Personal working style ("answer directly", "give me the call") | `CLAUDE.md`, auto memory (on by default since 2.1.59), output styles | **High.** This is arm B. The four dials mostly restate what a good CLAUDE.md already says, once per prompt. |
| Continuity: "where was I?" | Session recap: an automatic "while you were away" summary in interactive sessions after a few minutes away, plus `/recap`. Every new session's system prompt also carries a git status snapshot | **High for transcript recaps.** What stays uncovered: repo changes made *outside* the session during a long gap in a *resumed* session. That narrow slice is the only thing `continuity.delta` does. |
| Momentum: repeated failures | Claude sees every Bash output in its own transcript | **Already in context.** The plugin only counts and compresses. Its plausible value comes after compaction or deep in long autonomous loops, which the replay does not test. `retry-1` is labeled `decisive: transcript` for this reason. |
| Intent: explore / ship / review | Plan mode (enforced read-only), permission modes (`acceptEdits`, `auto`), or simply typing it | **High, and native modes enforce rather than suggest.** An injected sentence is weaker than plan mode for "review only". The Bm control tests whether `intent.mode` adds anything over the same words as plain text. My prediction is that it does not. |
| Capacity: a meeting soon | None native | **Unique.** This is the only dimension with no native equivalent, and it needs an opted-in calendar. |
| Stop-hook "keep going" | Auto mode and permission modes decide autonomy | Overlaps. Excluded from the work profile. |

**What this means.** Cadence's defensible territory is narrow: (a) facts that
are not in the transcript (calendar, out-of-band commits, a mode chosen outside
the session), and (b) compressing patterns that *are* in the transcript. The
fixtures label each case by where the deciding fact lives (`plugin`,
`transcript`, `none`), and the report breaks results out by that label.

## 3. Assumptions challenged

### In the product

- **"Ambient signals improve answers."** The brief already drops music,
  weather, battery, typing and time of day from the new profile. I agree. The
  noise pair tests whether C's ambient block *hurts*, and D sends nothing there.
- **"Intent needs a plugin."** Probably not (see section 2). The Bm control
  makes this falsifiable. If D ≈ Bm, retire `intent.mode` and put one line in
  CLAUDE.md, or use plan mode.
- **"Momentum is evidence Claude lacks."** In one replayed turn, it is not:
  the three failures are visible. A D win on `retry-1` would mean that *framing*
  the repetition helps, not that new information did. That is still worth
  knowing, but it is a different claim.
- **"Continuity needs a recap."** The native recap already exists. The work
  profile never recaps. It only names commits that landed since a checkpoint,
  and only after a gap of more than 30 minutes.

### In the methodology

1. **Identical inputs cannot differ except by sampling noise.** By design, D is
   silent on 7 of 12 fixtures, and there D's input is byte-identical to B's.
   Sampled separately, those 7 fixtures can only add spurious wins and losses
   to the primary comparison. **Change:** identical inputs within a fixture are
   called once and shown once. B and D then tie by construction. (The brief
   already asks to "reuse successful calls with identical inputs".) The
   consequence should be stated plainly: the bar "≥ 4 wins of 12" really means
   **≥ 4 wins out of the 5 fixtures where D speaks**, and two of those five are
   the intent pair. I did **not** relax the pre-registered rule.
2. **Matched pairs share history, so reuse stops at the fixture boundary.**
   Reusing across a pair would show the rater the same text twice and unblind
   it. Each fixture gets its own samples, which gives 41 unique calls (43 with
   the mode controls) instead of 48 (50).
3. **One sample per cell.** Model variance plausibly exceeds the effect size.
   The seed reproduces order, never text. Recommendation: if the first pass is
   close to the threshold, run a second, independent pass under a new run id
   before reading anything into it. A `--replicate` flag is a small follow-up.
   I did not build it.
4. **The rater is the designer and knows the hypothesis.** Responses that say
   "your calendar shows…" give their arm away. This is mitigated: the rater
   flags suspected unblinding per case, answers are never rewritten, and the
   answer key stays hidden until lock. A second rater would help more than
   anything else here.
5. **The rater sees the true situation, including facts only the plugin
   knows.** That is intentional. "Useful" is judged against reality, as you
   would judge it at your desk. But it means plugin-decisive fixtures measure
   "did the context help Claude reach the fact", which is the treatment effect
   itself.
6. **The replay is single-turn, with no tools and a serialized history.**
   "Next move" means the next *message*. Edits, interruptions and productivity
   are not measured, and no claim is made about them. The history is plain text
   in one user message, not real turns. Hook context is a `<hook_context>`
   block, not a `<system-reminder>`. The instructions are a
   `<personal_instructions>` block, not CLAUDE.md discovery (safe mode disables
   that). All arms get the same envelope, in the same order.
7. **Arm A is not quite stock Claude Code.** It runs with tools, MCP, plugins,
   hooks, memory and slash commands off. In effect it is "Claude Code's system
   prompt plus model", which is the cleanest stock reference available.
8. **The original plugin's fidelity in C.** The real legacy block, plus any
   PostToolUse edge messages the real detector would have fired over the
   fixture's test runs, are merged into one block, in the same position as D's
   context. In real use those messages arrive mid-history.
9. **Only next-move quality is scored** (0–2, coarse). Expect many ties. The
   flags (invented, unwanted action, interruption, redirect) carry the boundary
   evidence. With no tools, "unwanted action" can only show up as text, such
   as claiming to have edited or pushing to apply changes.
10. **Dates.** Claude Code's system prompt carries the real date. The fixtures
    carry December 2026 timestamps. Gaps are visible in the history either
    way.

## 4. Implementation decisions

- **Profile selection:** `CADENCE_PROFILE=work` or `cadence work on`.
  `CADENCE_PROFILE=legacy` forces the original. The default is legacy.
  Pause is checked first, as before.
- **One portable policy function:** `decideWork()` in `src/work/policy.ts`,
  used unchanged by the replay (arm D), `cadence work preview` and the live
  hooks.
- **At most one suggestion.** Priority: explicit intent → momentum → capacity →
  continuity. Lower-priority candidates are recorded as `suppressed` in the
  trace. Each hint is stated once per evidence key, so a standing mode does not
  repeat every prompt and starve the other rules.
- **Thresholds are initial guesses** in `DEFAULT_CONFIG` (30 min gap, 3 runs,
  20 min window, 15 min capacity) and can be varied per fixture.
- **One recognized runner:** Node's built-in test runner (`node --test`, or
  `npm test` that prints node:test's summary). Anything else is ignored. An
  unreadable run is `unknown`, never a failure.
- **Task change:** the policy resets momentum when the opaque `task` marker
  changes. The live adapter has no reliable task signal, so it leaves `task`
  unset. A passing run, a new signature, a session boundary or
  `cadence work dismiss` resets the streak.
- **Conflicts:** a standing mode that contradicts the current request (for
  example, "Review only. Don't edit." under ship) is omitted. The request wins.
- **No Stop behavior** in the work profile: it records a checkpoint and outputs
  nothing.
- **No new dependencies, no new network calls.** The calendar uses the existing
  opt-in ICS provider, and only its minutes, never the title.

## 5. What would make me retire Cadence

- D ties B everywhere it speaks, or wins only on the intent pair while
  D ≈ Bm. Then a good CLAUDE.md does the job and the machinery is overhead.
- C loses to B on the override or noise pairs. That confirms the original
  plugin's ambient framing hurts.
- The only D wins are on `retry-1` (transcript-decisive). Then the value is in
  wording, and one CLAUDE.md line ("if the same check fails twice with the same
  error, test the assumption") is the cheaper fix. Try that line in B before
  keeping any code.
