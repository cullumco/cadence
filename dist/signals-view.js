import { STALE_AFTER_MS } from "./providers/selfreport.js";
import { CALENDAR_LOOKAHEAD_MIN } from "./providers/calendar.js";
import { providerEnabled, providerSetting } from "./config.js";
export const LABEL_W = 12; // sub-row label column (the TUI aligns to it too)
const VALUE_W = 18; // value column, before a "(hidden: …)" note
function row(label, value, note) {
    const v = note ? `${value.padEnd(VALUE_W)} ${note}` : value;
    return `    ${label.padEnd(LABEL_W)}${v}`;
}
function top(label, value) {
    return `  ${label.padEnd(LABEL_W + 2)}${value}`;
}
export function ttlLeft(setAt, now) {
    const rem = Math.max(0, STALE_AFTER_MS - (now - setAt));
    const h = Math.floor(rem / 3_600_000);
    const m = Math.floor((rem % 3_600_000) / 60_000);
    return h > 0 ? `${h}h${String(m).padStart(2, "0")}m left` : `${m}m left`;
}
/* Value formatters shared with the TUI meters (src/tui.ts) — one source of
 * truth so the board and `cadence signals` can never drift apart. */
export function musicValue(m) {
    return `${JSON.stringify(m.track)}${m.artist ? ` — ${m.artist}` : ""}${m.player ? ` (${m.player})` : ""}`;
}
export function reportValue(r, now) {
    const text = r.text.length > 44 ? `${r.text.slice(0, 43)}…` : r.text;
    return `${JSON.stringify(text)} (${ttlLeft(r.setAt, now)})`;
}
export function gitValue(g) {
    const parts = [
        g.commitsLastHour > 0
            ? `${g.commitsLastHour} commit${g.commitsLastHour === 1 ? "" : "s"}/hr`
            : null,
        g.filesDirty > 0 ? `${g.filesDirty} dirty` : "clean tree",
        g.minSinceLastCommit != null ? `last commit ${g.minSinceLastCommit}m ago` : null,
        g.conflicted ? "mid-conflict" : null,
    ].filter(Boolean);
    return parts.join(", ");
}
function environmentRows(a, platform, providers) {
    if (!a)
        return [top("environment", "— unavailable")];
    const mac = platform === "darwin";
    const macNote = "— macOS only";
    const lines = ["  environment"];
    lines.push(row("time", `${a.partOfDay} (${a.dayOfWeek})`));
    lines.push(row("weather", a.weather ?? "— off (run: cadence set-location <lat> <lon>)"));
    // battery reads pmset on macOS and /sys/class/power_supply on Linux
    lines.push(!mac && platform !== "linux"
        ? row("battery", "— macOS/Linux only")
        : a.onBattery == null
            ? row("battery", "— unavailable")
            : a.onBattery
                ? row("battery", `unplugged${a.batteryPct != null ? `, ${a.batteryPct}%` : ""}`)
                : row("battery", `plugged in${a.batteryPct != null ? `, ${a.batteryPct}%` : ""}`, "(hidden: only shows unplugged)"));
    lines.push(!mac
        ? row("dark mode", macNote)
        : a.darkMode == null
            ? row("dark mode", "— unavailable")
            : a.darkMode
                ? row("dark mode", "on")
                : row("dark mode", "off", "(hidden: only shows on)"));
    lines.push(!mac
        ? row("displays", macNote)
        : a.displays == null
            ? row("displays", "— unavailable")
            : a.displays > 1
                ? row("displays", String(a.displays))
                : row("displays", String(a.displays), "(hidden: only shows >1)"));
    lines.push(!mac
        ? row("wifi", macNote)
        : !providerEnabled(providers, "wifi")
            ? row("wifi", "— off (run: cadence enable wifi)")
            : a.network
                ? row("wifi", JSON.stringify(a.network))
                : row("wifi", "— unavailable (macOS may require Location Services)"));
    lines.push(a.uptimeHours == null
        ? row("uptime", "— unavailable")
        : a.uptimeHours >= 12
            ? row("uptime", `${a.uptimeHours}h`)
            : row("uptime", `${a.uptimeHours}h`, "(hidden: only shows ≥12h)"));
    lines.push(a.loadHigh
        ? row("load", "high (machine busy)")
        : row("load", "normal", "(hidden: only shows high)"));
    lines.push(!mac
        ? row("focus", macNote)
        : a.focus == null
            ? row("focus", "— unavailable (terminal needs Full Disk Access)")
            : a.focus
                ? row("focus", "on")
                : row("focus", "off", "(hidden: only shows on)"));
    return lines;
}
function musicRows(m, providers) {
    const spotify = providerEnabled(providers, "spotify")
        ? row("source", "macOS apps + Linux MPRIS + Spotify (linked)")
        : row("source", "macOS apps + Linux MPRIS", "(anywhere: cadence spotify)");
    if (!m?.track)
        return [top("music", "— nothing playing"), spotify];
    const lines = ["  music"];
    lines.push(row("track", musicValue(m)));
    lines.push(m.vibe ? row("vibe", m.vibe) : row("vibe", "— no tags yet (looked up once per artist)"));
    lines.push(spotify);
    return lines;
}
function reportRow(r, now) {
    if (!r)
        return top("self_report", '— none set (run: cadence report "...")');
    return top("self_report", reportValue(r, now));
}
function gitRow(g) {
    if (!g)
        return top("git", "— not a git repo (signal is per-directory)");
    return top("git", gitValue(g));
}
function intentRow() {
    return top("intent", "— reads your prompt (the hook infers ship/think/debug per-prompt)");
}
function calendarRow(c, providers) {
    if (!providerEnabled(providers, "calendar"))
        return top("calendar", "— off (run: cadence calendar set-url <ics-url>)");
    if (!c)
        return top("calendar", `on — no event in the next ${Math.round(CALENDAR_LOOKAHEAD_MIN / 60)}h (or feed unreachable)`);
    const when = c.minutesToNextEvent <= 0 ? "starting now" : `in ${c.minutesToNextEvent}m`;
    return top("calendar", `next event ${when}${c.eventTitle ? ` — ${JSON.stringify(c.eventTitle)}` : ""}`);
}
function tempoRow(providers) {
    return providerEnabled(providers, "typingTempo")
        ? top("typing tempo", "on (opt-in) — rapid vs. considered prompt rhythm → pace")
        : top("typing tempo", "— off (opt-in: cadence enable typingTempo)");
}
function optInFlavorRows(providers, environment) {
    const sign = providerSetting(providers, "horoscope");
    return [
        "  opt-in flavor",
        row("focused app", providerEnabled(providers, "focusedApp")
            ? environment?.focusedApp ?? "on — nothing non-terminal in front"
            : "— off (cadence enable focusedApp)"),
        row("moon", providerEnabled(providers, "moon")
            ? "on — phase shows in the block"
            : "— off (cadence enable moon)"),
        row("horoscope", typeof sign === "string"
            ? `on (${sign}) — daily text shows in the block`
            : "— off (cadence enable horoscope <sign>)"),
    ];
}
export function renderSignalsTable(raw) {
    const providers = raw.providers ?? {};
    return [
        ...environmentRows(raw.environment, raw.platform, raw.providers ?? {}),
        ...musicRows(raw.music, providers),
        reportRow(raw.report, raw.now),
        intentRow(),
        gitRow(raw.git),
        calendarRow(raw.calendar, providers),
        top("activity", "— session-only (the hook injects it per-prompt)"),
        tempoRow(providers),
        ...optInFlavorRows(providers, raw.environment),
    ].join("\n");
}
