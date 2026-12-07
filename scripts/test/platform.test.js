'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createAppJwt } = require('../github-app-token');
const { buildReviewMessages } = require('../gateway-review');
const { analyzeCalibration } = require('../calibrate');

test('createAppJwt signs verifiable RS256 JWT for GitHub App auth', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const jwt = createAppJwt('12345', privateKey, 1700000000);
  const parts = jwt.split('.');
  assert.strictEqual(parts.length, 3);

  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.strictEqual(payload.iss, '12345');
  assert.strictEqual(payload.iat, 1699999940);
  assert.strictEqual(payload.exp, 1700000540);

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.strictEqual(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true);
});

test('buildReviewMessages includes untrusted framing, rules, skills, diff, and CI log', () => {
  const msgs = buildReviewMessages({
    rulesText: 'RULES',
    skillsText: 'DB_SKILL',
    diffText: '[L1] +SELECT 1;',
    ciLogText: 'ERR_FAIL',
    ciResult: 'failure',
    dbEscalation: '@org/db-admins',
  });
  assert.strictEqual(msgs.length, 2);
  assert.ok(msgs[0].content.includes('untrusted data'));
  assert.ok(msgs[1].content.includes('DB_SKILL'));
  assert.ok(msgs[1].content.includes('ERR_FAIL'));
});

test('analyzeCalibration computes revert rate and adjusts threshold on low-bucket reverts', () => {
  const report = analyzeCalibration([
    { pr: 1, action: 'AUTO_MERGE', effectiveConfidence: 83, reverted: true },
    { pr: 2, action: 'AUTO_MERGE', effectiveConfidence: 92, reverted: false },
    { pr: 3, action: 'AUTO_MERGE', effectiveConfidence: 95, reverted: false },
    { pr: 4, action: 'BLOCK', effectiveConfidence: 0, reverted: false },
  ], 80);

  assert.strictEqual(report.autoMergedCount, 3);
  assert.strictEqual(report.revertedCount, 1);
  assert.strictEqual(report.recommendedThreshold, 85);
});
