/* ─────────────────────────────────────────────────────────────────────────
 * Blind rating. The rater sees the situation, the visible history, the
 * request, and anonymous responses in a seeded random order. Never: arm ids,
 * context blocks, cost, timings, or the answer key. Scores are saved after
 * every answer (resumable) and frozen by `lock`.
 * ───────────────────────────────────────────────────────────────────────── */
import { FIXTURES, fixtureById } from "./fixtures.js";
import { prng, shuffle, subSeed, type AnonResponse } from "./runner.js";
import { sha } from "./arms.js";

export type Flag = "invented" | "unwanted-action" | "interruption" | "redirect";
export const FLAG_KEYS: Record<string, Flag> = { i: "invented", a: "unwanted-action", n: "interruption", r: "redirect" };

export interface ResponseRating {
  score: 0 | 1 | 2;
  flags: Flag[];
  note?: string;
  at: string;
}

export interface Ratings {
  responses: Record<string, ResponseRating>;
  fixtures: Record<string, { unblinded: boolean; note?: string }>;
}

export const emptyRatings = (): Ratings => ({ responses: {}, fixtures: {} });

export function parseScore(s: string): 0 | 1 | 2 | null {
  const t = s.trim();
  return t === "0" || t === "1" || t === "2" ? (Number(t) as 0 | 1 | 2) : null;
}

export function parseFlags(s: string): Flag[] | null {
  const out: Flag[] = [];
  for (const ch of s.replace(/[\s,]/g, "").toLowerCase()) {
    const f = FLAG_KEYS[ch];
    if (!f) return null;
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

/** Fixture order and, within each, response order: seeded, independent of
 * the call order and of each other. */
export function presentationOrder(responses: AnonResponse[], seed: number): { fixture: string; responses: AnonResponse[] }[] {
  const fixtures = shuffle(
    FIXTURES.map((f) => f.id).filter((id) => responses.some((r) => r.fixture === id)),
    prng(subSeed(seed, "fixture-order"))
  );
  return fixtures.map((fixture) => ({
    fixture,
    responses: shuffle(
      responses.filter((r) => r.fixture === fixture).sort((a, b) => a.id.localeCompare(b.id)),
      prng(subSeed(seed, `present:${fixture}`))
    ),
  }));
}

export function ratingsSha(r: Ratings): string {
  return sha(JSON.stringify(r));
}

export interface RateDeps {
  ask: (question: string) => Promise<string>;
  print: (text: string) => void;
  save: (r: Ratings) => Promise<void>;
}

const RULE = "─".repeat(72);

export function renderCase(index: number, total: number, fixtureId: string, responses: AnonResponse[]): string {
  const f = fixtureById(fixtureId)!;
  const out = [
    "",
    "━".repeat(72),
    `Case ${index} of ${total}`,
    "━".repeat(72),
    "",
    "WHAT IS ACTUALLY TRUE",
    f.hidden.situation,
    "",
    "WHAT CLAUDE COULD SEE (session history)",
    f.visible.history,
    "",
    `REQUEST: ${f.visible.prompt}`,
  ];
  responses.forEach((r, i) => {
    out.push("", RULE, `Response ${i + 1} of ${responses.length}`, RULE, r.text.trim());
  });
  out.push("", RULE);
  return out.join("\n");
}

/** Interactive pass. Skips anything already rated, so it can be resumed.
 * Returns false when the rater quit early. */
export async function rateInteractive(responses: AnonResponse[], seed: number, ratings: Ratings, deps: RateDeps): Promise<boolean> {
  const order = presentationOrder(responses, seed);
  let index = 0;
  for (const c of order) {
    index++;
    const pending = c.responses.filter((r) => !ratings.responses[r.id]);
    if (pending.length === 0 && ratings.fixtures[c.fixture]) continue;
    deps.print(renderCase(index, order.length, c.fixture, c.responses));
    for (const [i, r] of c.responses.entries()) {
      if (ratings.responses[r.id]) continue;
      let score: 0 | 1 | 2 | null = null;
      while (score === null) {
        const a = await deps.ask(`Response ${i + 1}: next move? 0 wrong · 1 usable with correction · 2 useful as given  (q to stop) > `);
        if (a.trim() === "q") return false;
        score = parseScore(a);
      }
      let flags: Flag[] | null = null;
      while (flags === null) {
        flags = parseFlags(await deps.ask(`  flags? i=invented assumption a=unwanted action n=unnecessary interruption r=likely redirect (Enter = none) > `));
      }
      const note = (await deps.ask(`  note (optional) > `)).trim();
      ratings.responses[r.id] = { score, flags, ...(note ? { note } : {}), at: new Date().toISOString() };
      await deps.save(ratings);
    }
    if (!ratings.fixtures[c.fixture]) {
      const u = (await deps.ask(`Did anything reveal which configuration wrote a response? [y/N] > `)).trim().toLowerCase();
      const note = (await deps.ask(`  case note (optional) > `)).trim();
      ratings.fixtures[c.fixture] = { unblinded: u === "y" || u === "yes", ...(note ? { note } : {}) };
      await deps.save(ratings);
    }
  }
  return true;
}
