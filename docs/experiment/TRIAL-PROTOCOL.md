# Two-week trial protocol (prepared, not started)

Start this only after the blind replay meets the decision rule
(RUNBOOK §5) and you have read the report. This trial is **unblinded**: you
will know which configuration is on.

## Design

- **Ten comparable work sessions:** five with B, five with D. Pair sessions
  with similar tasks (for example, two bug fixes, two small features, two
  reviews…).
- **Assign the order randomly within each pair.** Flip a coin, or run
  `node -e "console.log(Math.random()<.5?'B first':'D first')"` once per pair,
  before starting the pair.
- **The same personal instructions throughout:** put the frozen B text (in
  `src/experiment/arms.ts`, `PERSONAL_INSTRUCTIONS`) in your CLAUDE.md for all
  ten sessions.
- **No client material** in notes or anything exported from this trial.

## Configurations

| | Setup | Verify before starting |
|---|---|---|
| **B** | CLAUDE.md with the frozen instructions; Cadence silent: `cadence pause` (or launch without the plugin) | `cadence work status` says `paused: yes`; no `<user_state>`/`<work_context>` in the session; Stop never forces a continuation |
| **D** | Same CLAUDE.md; `cadence resume && cadence work on`; run Claude Code with this checkout's plugin (`claude --plugin-dir /path/to/cadence`) | `cadence work status` says `profile: work`, `paused: no`; `cadence work preview` runs |

Optional for D: opt into the calendar (`cadence calendar set-url …`) if you
want capacity to be testable. Use `cadence work mode …` only when you would
genuinely choose a mode.

## After each session (two minutes)

Fill in one row of `trial-log-template.csv`:

| field | meaning |
|---|---|
| `date`, `pair`, `config` | e.g. `2027-01-05`, `p3`, `D` |
| `task_category` | bugfix · feature · refactor · review · exploration · other |
| `minutes` | active minutes |
| `redirects` | **Count only** when you corrected Claude's approach, scope or level of detail |
| `helpful_interventions` | D only: hints that changed what happened for the better (`cadence work why` helps) |
| `interruptions` | hints or behaviors that cost you attention for nothing |
| `missed_cues` | moments the context *should* have said something and didn't |
| `setup_friction` | 0 none · 1 minor · 2 got in the way |
| `should_have_happened` | one sentence |

## Analysis

- Compare **redirects per hour**, B vs D, pair by pair, and read the matched
  notes side by side.
- **Keep a rule only if you can name a recurring situation where you would
  miss it.** "It was nice once" is not enough.
- Record setup friction honestly. A rule that helps but costs setup every
  session may still not be worth it.
- If D shows no clear advantage, retire the work profile. That is a valid
  outcome of this experiment.
