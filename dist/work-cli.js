/* ─────────────────────────────────────────────────────────────────────────
 * `cadence work` — inspect and control the experimental work profile.
 *
 *   cadence work status            on/off (and why), pause, mode, budget, state file
 *   cadence work on | off          opt in / out (writes "profile" in ~/.cadence/config.json)
 *   cadence work preview [--time]  what would be injected now (read-only)
 *   cadence work why               the last decision and why other rules stayed quiet
 *   cadence work mode explore|ship|review|clear
 *   cadence work budget 45m|clear  an explicit time budget for capacity
 *   cadence work dismiss [reason]  that hint was wrong: dismiss it, clear its evidence
 *   cadence work reset [--all]     delete experiment-owned state (this project / all)
 *
 * `cadence pause` keeps its meaning: everything silent, both profiles.
 * ───────────────────────────────────────────────────────────────────────── */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isPaused } from "./config.js";
import { profileFrom, projectId, preview } from "./work/live.js";
import { loadProject, saveProject, latestSessionKey, projectFile, resetProject, resetAll, workDir } from "./work/store.js";
const CONFIG_FILE = join(homedir(), ".cadence", "config.json");
const MODES = ["explore", "ship", "review"];
const REASONS = ["wrong", "irrelevant", "already-knew", "bad-timing", "other"];
async function loadCfg() {
    try {
        const v = JSON.parse(await readFile(CONFIG_FILE, "utf-8"));
        return v && typeof v === "object" ? v : {};
    }
    catch {
        return {};
    }
}
async function saveCfg(cfg) {
    await mkdir(join(homedir(), ".cadence"), { recursive: true });
    await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8");
}
export function parseDuration(s) {
    const m = /^(\d+)\s*(m|min|h)?$/i.exec(s.trim());
    if (!m)
        return null;
    const n = Number(m[1]);
    return (m[2]?.toLowerCase() === "h" ? n * 60 : n) * 60_000;
}
const say = (s) => console.log(`  ${s}`);
export async function cmdWork(args) {
    const [sub = "status", ...rest] = args;
    const cwd = process.cwd();
    const now = Date.now();
    switch (sub) {
        case "on": {
            const cfg = await loadCfg();
            cfg["profile"] = "work";
            await saveCfg(cfg);
            say("work profile ON (experimental). Legacy Cadence is untouched; `cadence work off` to return to it.");
            if (process.env["CADENCE_PROFILE"] === "legacy")
                say("note: CADENCE_PROFILE=legacy in this shell overrides the config.");
            return;
        }
        case "off": {
            const cfg = await loadCfg();
            delete cfg["profile"];
            await saveCfg(cfg);
            say("work profile OFF — original Cadence behavior. Experiment state kept; `cadence work reset --all` removes it.");
            return;
        }
        case "status": {
            const cfg = await loadCfg();
            const env = process.env["CADENCE_PROFILE"];
            const profile = profileFrom(env, cfg);
            const pid = await projectId(cwd);
            const st = await loadProject(pid);
            say(`profile: ${profile}${env ? ` (CADENCE_PROFILE=${env})` : cfg["profile"] ? " (config)" : " (default)"}`);
            say(`paused: ${(await isPaused()) ? "yes — every hook is silent" : "no"}`);
            say(`mode: ${st.mode ? `${st.mode.mode}${st.mode.session ? " (bound to a session)" : " (binds on your next prompt)"}` : "none"}`);
            say(`budget: ${st.budgetEndsAt ? `ends in ${Math.round((st.budgetEndsAt - now) / 60_000)}m` : "none"}`);
            say(`sessions tracked here: ${Object.keys(st.sessions).length} · state: ${projectFile(pid)}`);
            return;
        }
        case "preview": {
            const t0 = performance.now();
            const { block, decision } = await preview(cwd, now);
            const ms = performance.now() - t0;
            console.log(block || "  (nothing — the work profile would stay silent)");
            for (const t of decision.trace)
                say(`${t.rule}: ${t.outcome} — ${t.reason}`);
            if (rest.includes("--time"))
                say(`local cost: ${ms.toFixed(1)}ms (collection + policy + render)`);
            return;
        }
        case "why": {
            const pid = await projectId(cwd);
            const st = await loadProject(pid);
            const key = latestSessionKey(st);
            const d = key ? st.sessions[key]?.lastDecision : undefined;
            if (!d)
                return say("no decisions recorded for this project yet");
            say(`last decision ${Math.round((now - d.at) / 60_000)}m ago: ${d.rule ?? "silent"}`);
            for (const t of d.trace)
                say(`  ${t.rule}: ${t.outcome} — ${t.reason}${t.facts ? ` ${JSON.stringify(t.facts)}` : ""}`);
            return;
        }
        case "mode": {
            const [m] = rest;
            const pid = await projectId(cwd);
            const st = await loadProject(pid);
            if (m === "clear") {
                delete st.mode;
                await saveProject(pid, st, now);
                return say("mode cleared");
            }
            if (!m || !MODES.includes(m))
                return say(`usage: cadence work mode ${MODES.join("|")}|clear`);
            st.mode = { mode: m, session: null, setAt: now };
            await saveProject(pid, st, now);
            return say(`mode ${m}: applies to the next Claude Code session prompt in this project, until cleared or that session ends. Your request always wins.`);
        }
        case "budget": {
            const [v] = rest;
            const pid = await projectId(cwd);
            const st = await loadProject(pid);
            if (v === "clear") {
                delete st.budgetEndsAt;
                await saveProject(pid, st, now);
                return say("budget cleared");
            }
            const ms = v ? parseDuration(v) : null;
            if (!ms)
                return say("usage: cadence work budget 45m|2h|clear");
            st.budgetEndsAt = now + ms;
            await saveProject(pid, st, now);
            return say(`budget set: ${Math.round(ms / 60_000)}m. Near the end, Claude may mention a reversible stopping point — it will never stop or commit for you.`);
        }
        case "dismiss": {
            const reason = (rest[0] ?? "other");
            if (!REASONS.includes(reason))
                return say(`reason must be one of: ${REASONS.join(", ")}`);
            const pid = await projectId(cwd);
            const st = await loadProject(pid);
            const key = latestSessionKey(st);
            const s = key ? st.sessions[key] : undefined;
            const last = s?.lastDecision;
            if (!s || !last?.rule)
                return say("no hint to dismiss");
            // clear the evidence behind it so the same hint can't come straight back
            if (last.rule === "momentum.repeat")
                s.checks = [];
            if (last.rule === "intent.mode")
                delete st.mode;
            if (last.rule === "continuity.delta" && s.checkpoint)
                delete s.checkpoint;
            if (last.rule === "capacity.checkpoint")
                delete st.budgetEndsAt;
            st.dismissals.push({ at: now, rule: last.rule, reason });
            s.lastDecision = { ...last, rule: null };
            await saveProject(pid, st, now);
            return say(`dismissed ${last.rule} (${reason}); its evidence was cleared. No automatic learning happens.`);
        }
        case "reset": {
            if (rest.includes("--all")) {
                await resetAll();
                return say(`removed ${workDir()} (all work-profile state). Legacy Cadence state untouched.`);
            }
            const pid = await projectId(cwd);
            await resetProject(pid);
            return say("removed this project's work-profile state");
        }
        default:
            console.log(`  usage: cadence work status|on|off|preview [--time]|why|mode <explore|ship|review|clear>|budget <45m|clear>|dismiss [${REASONS.join("|")}]|reset [--all]`);
            process.exitCode = 1;
    }
}
