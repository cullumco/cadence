/* ─────────────────────────────────────────────────────────────────────────
 * Cadence signal types.
 *
 * Music is now IDENTITY-ONLY. Spotify's audio-features endpoint was
 * deprecated for new apps (2024-11-27) and dev-mode went Premium-only
 * (2026-02), so energy/valence/tempo are gone. Track + artist come from
 * the OS now-playing channel instead — no auth, no Premium, any player.
 *
 * The four embodied dimensions, each a provider emitting one Signal:
 *   - MusicSignal      → what's playing            (music)
 *   - SelfReportSignal → what you told us          (mood, ground truth)
 *   - IntentSignal     → what your prompt implies  (mood, inferred from words)
 *   - ActivitySignal   → your motor/typing tempo   (mood, inferred)
 *   - GitSignal        → your work state           (context)
 *   - PlaceSignal      → where & in what setting    (place)
 * ───────────────────────────────────────────────────────────────────────── */
export {};
