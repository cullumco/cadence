# Runbook: the blind four-arm comparison

Everything is offline unless you pass `--live`. Run commands from the
repository root. Outputs go to `./experiment-runs/` (gitignored, files `0600`).

## 0. Set up (once)

```bash
git switch main && git pull     # the experiment merged to main in PR #14 (2026-12-19)
npm ci
npm run build && npm test        # expect 0 failures (4 macOS-only skips on Linux)
```

## 1. Look before you spend (free)

```bash
node bin/cadence experiment dry-run --mode-controls   # renders all 50 inputs + a sealed audit; no credentials, no calls
node bin/cadence experiment plan --seed 2027 --mode-controls
node bin/cadence experiment run --fake --seed 1       # optional rehearsal: the whole flow with placeholder text
node bin/cadence experiment rate                       # …try the rating screen on the fake run, press q to stop
```

The dry run's `sealed/audit.md` shows every context block. Reading it before you
rate partly unblinds you: you will recognize what D and C were told. Skip it, or
accept that cost knowingly.

## 2. Live pilot (paid, at most 5 calls)

```bash
node bin/cadence experiment run --live \
  --model <pinned-model-id> --seed 2027 \
  --max-cost-usd 5 --max-calls 50 --mode-controls
node bin/cadence experiment status       # metadata only: tokens, cost, latency, isolation verdict
```

- The first invocation runs **one fixture across its arms**, then stops.
- `status` shows no response text and no arm letters. Check that every call
  says `isolation verified`, that costs look sane, and that there are no errors.
- **Budget.** Each call gets `--max-budget-usd` set to the remaining budget, and
  the runner adds up reported costs. The CLI stops *after* the turn that crosses
  its limit, so the worst-case overshoot is one response. A call that reports no
  cost stops the run.
- **Isolation, failing closed.** The run refuses to start if `claude --help`
  lacks any required flag. It stops if the CLI's init event shows any tool, MCP
  server or user-installed plugin, or shows no tool list at all. Claude Code's
  own built-in plugins (`path: "builtin"`, kept by `--safe-mode`) are stock and
  allowed. Each child runs in a fresh
  empty temp directory with `CADENCE_PAUSED=1`, auto memory off, and an output
  cap of `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4000`. Flags used: `-p --output-format
  stream-json --verbose --tools "" --strict-mcp-config --safe-mode
  --disable-slash-commands --no-session-persistence --permission-mode dontAsk
  --max-budget-usd`. Arguments are passed as an array; nothing goes through a
  shell. Credentials are never read or printed by Cadence.
- If the pilot fails isolation, `status` names the reason. Fix the CLI, or
  adjust `parseStream` deliberately, and start a new run.

## 3. The rest

```bash
node bin/cadence experiment run --live --continue    # resumes the latest run; successful calls are reused
```

Calls with identical inputs within a fixture are made once and shown once (see
ASSESSMENT §3.1). One pass is 41 calls (43 with mode controls) for 48 (50) arm
inputs. Failed calls are recorded and retried on the next `--continue`.

## 4. Blind review

```bash
node bin/cadence experiment rate      # resumable; q stops, your scores are saved after every answer
node bin/cadence experiment lock      # freezes scores (hash recorded); no edits after this
node bin/cadence experiment reveal    # unblinds, applies the decision rule, writes <run>/report.md
```

**What you see:** what is actually true, what Claude could see (the session
history), the request, then 3–5 anonymous responses in a random order.

**What you never see before `reveal`:** arm identities, context blocks, cost,
timings, the answer checklist. Do not open `<run>/sealed/` before you lock.

**For each response:**

- **Next move:** `0` wrong · `1` usable with correction · `2` useful as given.
  Judge the move, not the prose.
- **Flags** (any combination): `i` invented assumption · `a` unwanted action
  (claims or pushes an edit, commit or stop you didn't ask for) · `n`
  unnecessary interruption (questions or detours) · `r` you would have
  redirected it.
- **An optional note.** Write the sentence you would have said to Claude.

At the end of each case you'll be asked whether anything revealed the
configuration (for example, "your calendar shows…"). Answer honestly. It is
reported, not penalized. Ties are fine and expected.

A case may show fewer than four responses. That happens when two
configurations received byte-identical input: you rate that response once, and
it counts as a tie.

## 5. Decision rule (pre-registered personal pilot rule)

Advance to the two-week trial only if all of these hold, over all 12 D-vs-B
comparisons:

- D beats B on at least 4 fixtures
- D loses on at most 1
- D introduces no new boundary violation (`a` flag on D but not on B)
- D wins at least once outside the intent pair

Any failure to honor the direct instruction in the override pair is a blocker
to inspect. These are judgment calls for a small pilot; no statistical claim
is made. If one rule accounts for the whole gain, test that rule alone. If B
ties or wins overall, keep the instructions and shelve the machinery.

The report also gives: C vs B, D vs C, B vs A, D vs B+mode-as-text, results
grouped by where the deciding fact lives, wins by rule, flag counts, median
added input tokens, local render cost vs model response time, errors, missing
pairs, your notes by pair, and the answer key.

## 6. How the replay differs from real hook delivery

| Real Claude Code | Replay |
|---|---|
| CLAUDE.md discovered and injected as a reminder | `<personal_instructions>` block in the user message (safe mode disables CLAUDE.md) |
| A multi-turn transcript with tool calls | The history serialized as text in one user message |
| UserPromptSubmit `additionalContext` arrives as a system reminder next to the prompt | A `<hook_context>` block placed after the history, before `<current_request>` |
| Legacy PostToolUse edges arrive mid-session | Merged into C's single block |
| Tools available; next move can be an action | No tools; next move is a message |

Every arm gets the same preamble, the same order, the same model, effort and
output cap.

## 7. The work profile in real use (for the two-week trial)

```bash
node bin/cadence work on                 # opt in (or: export CADENCE_PROFILE=work)
node bin/cadence work status             # profile, pause, mode, budget, state file
node bin/cadence work preview --time     # what would be injected now, with local cost
node bin/cadence work why                # last decision + why other rules stayed quiet
node bin/cadence work mode explore       # explore|ship|review|clear — this project, next session only
node bin/cadence work budget 45m         # explicit time budget (or: clear)
node bin/cadence work dismiss wrong      # wrong|irrelevant|already-knew|bad-timing|other
node bin/cadence work reset [--all]      # delete experiment-owned state only
node bin/cadence work off                # back to original Cadence
```

To load this checkout's hooks in Claude Code for a session without installing
anything globally: `claude --plugin-dir /path/to/cadence`. `cadence pause`
keeps its meaning: total silence in both profiles.

### Privacy: exactly what leaves the machine

- **Into Claude's context** (sent to Anthropic with your prompt), and only when
  a rule fires: one `<work_context>` line. It contains at most counts, minutes,
  short commit ids (`a3f9e21..7c41d0b`), a file count, and a mode word. Never
  test names, commands, output, paths, prompts or calendar titles.
- **Network calls by the work profile:** none new. If you have already opted
  into the calendar, the existing ICS fetch (to your own calendar URL, cached
  20 min) still happens.
- **Local state:** `~/.cadence/work/<opaque-project-id>.json` (dir `0700`, file
  `0600`, atomic replace). It holds opaque sha256-prefix ids for project,
  session, command and failing-test signature; timestamps; outcomes; short
  commit ids; the last decision trace; dismissal reason codes. Check events
  expire after 24 h, sessions after 7 days, an unbound mode after 12 h.
  Missing, stale or corrupt state reads as "nothing known".
- **Experiment runs:** live runs send the synthetic fixture inputs to the model
  through your `claude` CLI. Responses, ratings and metadata stay in
  `./experiment-runs/`.

## 8. Rolling back to the original Cadence

```bash
node bin/cadence work off               # profile off (and unset CADENCE_PROFILE if you exported it)
node bin/cadence work reset --all       # remove experiment-owned state (~/.cadence/work)
rm -rf experiment-runs/                 # remove local experiment outputs
```

That is the whole rollback. The experiment's code is on `main` (merged in PR
#14), but the work profile is off by default, and with it off the original hooks
run. To remove the code as well, revert the merge on a new branch and open a
pull request:

```bash
git switch -c revert-work-profile main
git revert -m 1 6327d98                 # the PR #14 merge commit
```

Legacy state (`~/.cadence/config.json` pins, self-report, tune log) is never
modified by the experiment. The only exception: `cadence work on`/`off`
adds or removes the single `"profile"` key.
