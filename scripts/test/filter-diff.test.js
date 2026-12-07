'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isIgnoredPath, scanSecrets, annotateDiff, chunkDiff, filterDiff } = require('../filter-diff');

test('isIgnoredPath matches lockfiles, minified, dist, and generated files', () => {
  assert.ok(isIgnoredPath('package-lock.json'));
  assert.ok(isIgnoredPath('web/yarn.lock'));
  assert.ok(isIgnoredPath('pnpm-lock.yaml'));
  assert.ok(isIgnoredPath('dist/bundle.js'));
  assert.ok(isIgnoredPath('src/foo.min.js'));
  assert.ok(isIgnoredPath('src/schema.generated.ts'));
  assert.strictEqual(isIgnoredPath('src/sum.js'), false);
});

test('filterDiff strips lockfiles and preserves small bug file when large file exceeds limit', () => {
  const lock = 'diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1,1 +1,2 @@\n+{"lockfileVersion":3}\n';
  const bigLines = Array.from({ length: 1000 }, (_, i) => `+const x${i} = ${i};`).join('\n');
  const big = `diff --git a/big.js b/big.js\n--- /dev/null\n+++ b/big.js\n@@ -0,0 +1,1000 @@\n${bigLines}\n`;
  const small = 'diff --git a/sum.js b/sum.js\n--- a/sum.js\n+++ b/sum.js\n@@ -1,3 +1,3 @@\n-for (let i = 0; i < n; i++)\n+for (let i = 0; i <= n; i++)\n';

  const res = filterDiff(lock + big + small, 100);
  assert.deepStrictEqual(res.ignored, ['package-lock.json']);
  assert.strictEqual(res.truncated, true);
  assert.ok(res.keptLines <= 100);
  assert.ok(!res.diff.includes('package-lock.json'));
  assert.ok(res.diff.includes('i <= n'), 'small file diff must survive truncation');
  assert.ok(res.diff.includes('truncated'), 'large file truncation marker expected');
  assert.ok(res.note.includes('ignored 1') && res.note.includes('truncated'));
});

test('filterDiff returns empty note when under limit with no ignored files', () => {
  const small = 'diff --git a/sum.js b/sum.js\n--- a/sum.js\n+++ b/sum.js\n@@ -1 +1 @@\n-a\n+b\n';
  const res = filterDiff(small, 500);
  assert.strictEqual(res.truncated, false);
  assert.deepStrictEqual(res.ignored, []);
  assert.strictEqual(res.note, '');
});

test('scanSecrets detects added secrets, masks previews, and ignores removals/placeholders', () => {
  const diff = [
    'diff --git a/src/config.js b/src/config.js',
    '--- a/src/config.js',
    '+++ b/src/config.js',
    '@@ -1,3 +1,4 @@',
    ' const ok = true;',
    '-const oldKey = "AKIAIOSFODNN7EXAMPLE";',
    '+const awsKey = "AKIAIOSFODNN7EXAMPLE";',
    '+const devPass = "changeme_placeholder_123";',
  ].join('\n');

  const hits = scanSecrets(diff);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].file, 'src/config.js');
  assert.strictEqual(hits[0].line, 2);
  assert.strictEqual(hits[0].rule, 'AWS Access Key');
  assert.ok(!hits[0].maskedPreview.includes('IOSFODNN7'));
});

test('annotateDiff prefixes new-file line numbers and [DEL] markers', () => {
  const diff = [
    'diff --git a/sum.js b/sum.js',
    '--- a/sum.js',
    '+++ b/sum.js',
    '@@ -1,3 +10,3 @@',
    ' line10',
    '-removed',
    '+added11',
    ' line12',
  ].join('\n');

  const annotated = annotateDiff(diff);
  assert.ok(annotated.includes('[L10]  line10'));
  assert.ok(annotated.includes('[DEL] -removed'));
  assert.ok(annotated.includes('[L11] +added11'));
  assert.ok(annotated.includes('[L12]  line12'));
});

test('chunkDiff splits multi-file diffs cleanly within chunk limits', () => {
  const mkFile = (name, lines) =>
    `diff --git a/${name} b/${name}\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines} @@\n` +
    Array.from({ length: lines }, (_, i) => `+const v${i} = ${i};`).join('\n') + '\n';
  const raw = mkFile('a.js', 20) + mkFile('b.js', 20) + mkFile('c.js', 20);

  const res = chunkDiff(raw, 30, 4, { annotate: true });
  assert.strictEqual(res.truncated, false);
  assert.strictEqual(res.chunks.length, 3);
  assert.ok(res.chunks[0].includes('[L1] +const v0 = 0;'));

  const capped = chunkDiff(raw, 30, 2);
  assert.strictEqual(capped.truncated, true);
  assert.strictEqual(capped.chunks.length, 2);
});
