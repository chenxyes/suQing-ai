/**
 * Entry point running formal invariant proofs and counterexample witnesses
 * across all 5 core subsystem groups.
 * Exits 0 when no harness/script execution failed (PROVED and REFUTED reports succeed).
 */
import { ensureMemoryDb, formatAndSummarize } from './harness.mjs';
import { runGroup1Checks } from './group1_emotion_life_arc.mjs';
import { runGroup2Checks } from './group2_safety_privacy_netguard.mjs';
import { runGroup3Checks } from './group3_memory_provenance_vectors.mjs';
import { runGroup4Checks } from './group4_dedup_cooldown_schedule.mjs';
import { runGroup5Checks } from './group5_wardrobe_weather_photo_reply.mjs';

async function main() {
  await ensureMemoryDb();
  await runGroup1Checks();
  await runGroup2Checks();
  await runGroup3Checks();
  await runGroup4Checks();
  await runGroup5Checks();

  const summary = formatAndSummarize();
  process.exitCode = summary.failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error('Fatal runner error:', err);
  process.exitCode = 1;
});
