#!/usr/bin/env node
'use strict';

/**
 * Analyzes historical `AUTO_MERGE` decision telemetry + post-merge revert records
 * to measure empirical revert rates and recommend a calibrated `score_threshold`.
 */
const fs = require('node:fs');

function analyzeCalibration(records, currentThreshold = 80) {
  const list = Array.isArray(records) ? records : [];
  const autoMerged = list.filter((r) => r && r.action === 'AUTO_MERGE');
  const reverted = autoMerged.filter((r) => r.reverted === true);
  const revertRate = autoMerged.length === 0 ? 0 : reverted.length / autoMerged.length;

  const buckets = [
    { label: '81-85', min: 81, max: 85, total: 0, reverted: 0 },
    { label: '86-90', min: 86, max: 90, total: 0, reverted: 0 },
    { label: '91-100', min: 91, max: 100, total: 0, reverted: 0 },
  ];

  for (const r of autoMerged) {
    const conf = Number(r.effectiveConfidence ?? r.confidence ?? 0);
    const b = buckets.find((x) => conf >= x.min && conf <= x.max);
    if (b) {
      b.total++;
      if (r.reverted) b.reverted++;
    }
  }

  let recommendedThreshold = currentThreshold;
  if (buckets[0].reverted > 0) recommendedThreshold = Math.max(recommendedThreshold, 85);
  if (buckets[1].reverted > 0) recommendedThreshold = Math.max(recommendedThreshold, 90);

  return {
    totalDecisions: list.length,
    autoMergedCount: autoMerged.length,
    revertedCount: reverted.length,
    revertRate,
    buckets,
    recommendedThreshold,
  };
}

if (require.main === module) {
  const file = process.argv[2];
  const threshold = Number(process.argv[3] || 80);
  if (!file || !fs.existsSync(file)) {
    console.error('Usage: calibrate.js <telemetry.json> [currentThreshold]');
    process.exit(2);
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const report = analyzeCalibration(raw, threshold);
  console.log(JSON.stringify(report, null, 2));
}

module.exports = { analyzeCalibration };
