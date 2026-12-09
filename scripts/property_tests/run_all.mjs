import './test_env.mjs';
import { summarizeResults, formatFailure, getGlobalSeed } from './pbt.mjs';
import emotionLifeArcSuite from './emotion_life_arc.prop.mjs';
import memorySuite from './memory.prop.mjs';
import safetyGuardsSuite from './safety_guards.prop.mjs';
import dedupTimeProactiveSuite from './dedup_time_proactive.prop.mjs';
import photoWardrobeWeatherSuite from './photo_wardrobe_weather.prop.mjs';
import replyProvidersIlinkSuite from './reply_providers_ilink.prop.mjs';
import worksTasksDigestSuite from './works_tasks_digest.prop.mjs';

const EXPECTED_BUG_CLASSES = Array.from(
  { length: 31 },
  (_, idx) => `BC-${String(idx + 1).padStart(2, '0')}`,
);

const SUITES = [
  emotionLifeArcSuite,
  memorySuite,
  safetyGuardsSuite,
  dedupTimeProactiveSuite,
  photoWardrobeWeatherSuite,
  replyProvidersIlinkSuite,
  worksTasksDigestSuite,
];

const allResults = [];
const suiteSummaries = [];

for (const suite of SUITES) {
  const summary = await suite.run((res) => {
    if (!res.passed) {
      console.error(formatFailure(res));
    }
  });
  suiteSummaries.push(summary);
  allResults.push(...summary.results);
}

const overall = summarizeResults('ALL', allResults);
const byBugClass = new Map(overall.bugClasses.map(entry => [entry.bugClassId, entry]));
const missingClasses = EXPECTED_BUG_CLASSES.filter(id => !byBugClass.has(id));

console.log('\n=== Property Test Suites ===');
for (const s of suiteSummaries) {
  const status = s.passed ? 'PASS' : 'FAIL';
  console.log(
    `  ${status} ${s.label.padEnd(24)} properties=${s.passedCount}/${s.propertyCount} ` +
    `bugClasses=${s.bugClassCount} trials=${s.trialsExecuted} duration=${s.durationMs}ms`,
  );
}

console.log('\n=== Bug-Class Coverage (BC-01..BC-31) ===');
for (const id of EXPECTED_BUG_CLASSES) {
  const entry = byBugClass.get(id);
  if (!entry) {
    console.log(`  MISS ${id} properties=0/0 trials=0`);
    continue;
  }
  const status = entry.failed === 0 ? 'PASS' : 'FAIL';
  console.log(
    `  ${status} ${id} properties=${entry.passed}/${entry.properties} trials=${entry.trials}`,
  );
}

const extraClasses = overall.bugClasses
  .map(e => e.bugClassId)
  .filter(id => !EXPECTED_BUG_CLASSES.includes(id));

for (const id of extraClasses) {
  const entry = byBugClass.get(id);
  const status = entry.failed === 0 ? 'PASS' : 'FAIL';
  console.log(`  ${status} ${id} properties=${entry.passed}/${entry.properties} trials=${entry.trials}`);
}

const coveredExpected = EXPECTED_BUG_CLASSES.length - missingClasses.length;
const allOk = overall.passed && missingClasses.length === 0;

console.log(
  `\n[PBT:ALL] status=${allOk ? 'PASS' : 'FAIL'} bugClasses=${coveredExpected}/${EXPECTED_BUG_CLASSES.length} ` +
  `properties=${overall.passedCount}/${overall.propertyCount} trials=${overall.trialsExecuted} ` +
  `duration=${overall.durationMs}ms seed=${getGlobalSeed()}`,
);

if (missingClasses.length > 0) {
  console.error(`Missing bug classes: ${missingClasses.join(', ')}`);
}

if (!allOk) {
  process.exitCode = 1;
}
