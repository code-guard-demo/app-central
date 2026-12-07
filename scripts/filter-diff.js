#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const IGNORE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|\.min\.(?:js|css)$|(?:^|\/)dist\/|\.generated\.[^/]+$/i;

const SECRET_RULES = [
  { name: 'AWS Access Key', re: /\b(AKIA[0-9A-Z]{16})\b/ },
  { name: 'GitHub Token', re: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'Private Key', re: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----)/ },
  { name: 'Stripe Live Key', re: /\b(sk_live_[A-Za-z0-9]{16,})\b/ },
  { name: 'Slack Token', re: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/ },
  { name: 'Google API Key', re: /\b(AIza[0-9A-Za-z\-_]{35})\b/ },
  {
    name: 'Hardcoded Secret Assignment',
    re: /(?:password|passwd|api_key|apikey|secret_key|private_key|auth_token|access_token)\s*[:=]\s*['"]([A-Za-z0-9/+=._-]{16,})['"]/i,
    ignoreMatch: (val) => /^(?:changeme|example|dummy|placeholder|your[_-]|test[_-]|xxxx+|0000+)/i.test(val),
  },
];

function maskSecret(val) {
  const s = String(val || '');
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function isIgnoredPath(filePath) {
  return IGNORE_RE.test(String(filePath || '').trim());
}

function parseSectionPath(section) {
  const firstLine = section.split('\n', 1)[0] || '';
  const m = firstLine.match(/^diff --git a\/.+ b\/(.+)$/);
  return m ? m[1].replace(/^"|"$/g, '') : '';
}

/**
 * Scans added diff lines (`+`) in non-ignored files for high-confidence secrets
 * before any diff text leaves the runner to an external LLM.
 */
function scanSecrets(rawDiff) {
  const raw = String(rawDiff || '');
  if (!raw.trim()) return [];
  const rawSections = raw.split(/^(?=diff --git )/m).filter(Boolean);
  const hits = [];

  for (const text of rawSections) {
    const filePath = parseSectionPath(text);
    if (filePath && isIgnoredPath(filePath)) continue;
    let newLine = 0;
    for (const row of text.split('\n')) {
      const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) { newLine = parseInt(hunk[1], 10); continue; }
      if (newLine === 0 || row.startsWith('+++') || row.startsWith('---')) continue;
      if (row.startsWith('-')) continue;
      if (row.startsWith('\\')) continue;
      if (row.startsWith('+')) {
        const content = row.slice(1);
        for (const rule of SECRET_RULES) {
          const m = content.match(rule.re);
          if (m && m[1] && !(rule.ignoreMatch && rule.ignoreMatch(m[1]))) {
            hits.push({
              file: filePath || 'unknown',
              line: newLine,
              rule: rule.name,
              maskedPreview: maskSecret(m[1]),
            });
            break;
          }
        }
      }
      newLine++;
    }
  }
  return hits;
}

/**
 * Prefixes context and added diff lines with `[L<newLine>]` (and `[DEL]` for removals)
 * so LLM reviewers report exact new-file line numbers instead of unified-diff offsets.
 */
function annotateDiff(diffText) {
  const raw = String(diffText || '');
  if (!raw.trim()) return raw;
  const out = [];
  let newLine = 0;

  for (const row of raw.split('\n')) {
    if (row.startsWith('diff --git ')) { newLine = 0; out.push(row); continue; }
    if (row.startsWith('index ') || row.startsWith('--- ') || row.startsWith('+++ ') || row.startsWith('new file ') || row.startsWith('deleted file ') || row.startsWith('... [truncated')) {
      out.push(row);
      continue;
    }
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = parseInt(hunk[1], 10);
      out.push(row);
      continue;
    }
    if (newLine === 0) {
      out.push(row);
      continue;
    }
    if (row.startsWith('-')) {
      out.push(`[DEL] ${row}`);
    } else if (row.startsWith('\\')) {
      out.push(row);
    } else if (row.startsWith('+') || row.startsWith(' ')) {
      out.push(`[L${newLine}] ${row}`);
      newLine++;
    } else {
      out.push(row);
    }
  }
  return out.join('\n');
}

function splitSectionByHunks(sectionText, maxChunkLines) {
  const lines = sectionText.replace(/\n$/, '').split('\n');
  if (lines.length <= maxChunkLines) return [lines];

  const headerLines = [];
  const hunks = [];
  let currentHunk = null;
  for (const line of lines) {
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = [line];
    } else if (!currentHunk) {
      headerLines.push(line);
    } else {
      currentHunk.push(line);
    }
  }
  if (currentHunk) hunks.push(currentHunk);
  if (hunks.length <= 1) return [lines];

  const groups = [];
  let cur = [...headerLines];
  for (const hunk of hunks) {
    if (cur.length + hunk.length > maxChunkLines && cur.length > headerLines.length) {
      groups.push(cur);
      cur = [...headerLines, ...hunk];
    } else {
      cur.push(...hunk);
    }
  }
  if (cur.length > headerLines.length) groups.push(cur);
  return groups;
}

/**
 * Splits a large PR diff into file/hunk chunks bounded by `maxChunkLines` and `maxChunks`
 * so clean multi-file refactors can be reviewed without blind tail truncation.
 */
function chunkDiff(rawDiff, maxChunkLines = 500, maxChunks = 4, { annotate = false } = {}) {
  const raw = String(rawDiff || '');
  if (!raw.trim()) {
    return { chunks: [], ignored: [], truncated: false, totalLines: 0, keptOriginalLines: 0, note: '' };
  }
  const limit = Number.isFinite(Number(maxChunkLines)) && Number(maxChunkLines) > 0 ? Math.floor(Number(maxChunkLines)) : 500;
  const chunkLimit = Number.isFinite(Number(maxChunks)) && Number(maxChunks) > 0 ? Math.floor(Number(maxChunks)) : 4;
  const rawSections = raw.split(/^(?=diff --git )/m).filter(Boolean);
  const ignored = [];
  const units = [];
  let keptOriginalLines = 0;

  for (const text of rawSections) {
    const filePath = parseSectionPath(text);
    if (filePath && isIgnoredPath(filePath)) {
      ignored.push(filePath);
    } else {
      const sectionLines = text.replace(/\n$/, '').split('\n');
      keptOriginalLines += sectionLines.length;
      const splitUnits = splitSectionByHunks(text, limit);
      for (const u of splitUnits) units.push({ path: filePath || 'unknown', lines: u });
    }
  }

  if (units.length === 0) {
    const note = ignored.length > 0 ? ` | diff: ignored ${ignored.length}` : '';
    return { chunks: [], ignored, truncated: false, totalLines: raw.split('\n').length, keptOriginalLines: 0, note };
  }

  let truncated = false;
  const rawChunks = [];
  let current = [];
  let currentCount = 0;

  for (const u of units) {
    if (u.lines.length > limit) {
      if (current.length > 0) {
        rawChunks.push(current);
        current = [];
        currentCount = 0;
      }
      const keepCount = Math.max(1, limit - 1);
      const dropped = u.lines.length - keepCount;
      rawChunks.push([[...u.lines.slice(0, keepCount), `... [truncated ${dropped} lines in ${u.path}]`]]);
      truncated = true;
      continue;
    }
    if (currentCount + u.lines.length > limit && current.length > 0) {
      rawChunks.push(current);
      current = [u.lines];
      currentCount = u.lines.length;
    } else {
      current.push(u.lines);
      currentCount += u.lines.length;
    }
  }
  if (current.length > 0) rawChunks.push(current);

  if (rawChunks.length > chunkLimit) {
    truncated = true;
    rawChunks.length = chunkLimit;
  }

  const chunks = rawChunks.map((group) => {
    const joined = group.map((ls) => ls.join('\n')).join('\n') + '\n';
    return annotate ? annotateDiff(joined) : joined;
  });

  const parts = [];
  if (ignored.length > 0) parts.push(`ignored ${ignored.length}`);
  if (chunks.length > 1) parts.push(`${chunks.length} chunks`);
  if (truncated) parts.push(`capped at ${chunks.length}x${limit} lines`);
  const note = parts.length > 0 ? ` | diff: ${parts.join(', ')}` : '';

  return {
    chunks,
    ignored,
    truncated,
    totalLines: raw.split('\n').length,
    keptOriginalLines,
    note,
  };
}

function filterDiff(rawDiff, maxLines = 500, { annotate = false } = {}) {
  const raw = String(rawDiff || '');
  if (!raw.trim()) {
    return { diff: '', ignored: [], totalLines: 0, keptOriginalLines: 0, keptLines: 0, truncated: false, note: '' };
  }

  const limit = Number.isFinite(Number(maxLines)) && Number(maxLines) > 0 ? Math.floor(Number(maxLines)) : 500;
  const rawSections = raw.split(/^(?=diff --git )/m).filter(Boolean);
  const ignored = [];
  const kept = [];

  for (const text of rawSections) {
    const filePath = parseSectionPath(text);
    if (filePath && isIgnoredPath(filePath)) {
      ignored.push(filePath);
    } else {
      const lines = text.replace(/\n$/, '').split('\n');
      kept.push({ path: filePath || 'unknown', lines });
    }
  }

  const keptOriginalLines = kept.reduce((sum, s) => sum + s.lines.length, 0);
  if (kept.length === 0) {
    const note = ignored.length > 0 ? ` | diff: ignored ${ignored.length}` : '';
    return { diff: '', ignored, totalLines: raw.split('\n').length, keptOriginalLines: 0, keptLines: 0, truncated: false, note };
  }

  let truncated = false;
  let outputSections = kept.map((s) => s.lines);

  if (keptOriginalLines > limit) {
    truncated = true;
    // Allocate smallest files first so one huge file cannot crowd out small bug diffs.
    const order = kept.map((_, i) => i).sort((a, b) => kept[a].lines.length - kept[b].lines.length);
    const allocated = new Array(kept.length);
    let remaining = limit;

    for (let k = 0; k < order.length; k++) {
      const idx = order[k];
      const lines = kept[idx].lines;
      const share = Math.max(1, Math.floor(remaining / (order.length - k)));
      if (lines.length <= share) {
        allocated[idx] = lines;
        remaining -= lines.length;
      } else if (share === 1) {
        allocated[idx] = [`... [truncated ${lines.length} lines in ${kept[idx].path}]`];
        remaining -= 1;
      } else {
        const keepCount = share - 1;
        const dropped = lines.length - keepCount;
        allocated[idx] = [...lines.slice(0, keepCount), `... [truncated ${dropped} lines in ${kept[idx].path}]`];
        remaining -= share;
      }
    }
    outputSections = allocated;
  }

  const joined = outputSections.map((ls) => ls.join('\n')).join('\n') + '\n';
  const diff = annotate ? annotateDiff(joined) : joined;
  const keptLines = outputSections.reduce((sum, ls) => sum + ls.length, 0);
  const parts = [];
  if (ignored.length > 0) parts.push(`ignored ${ignored.length}`);
  if (truncated) parts.push(`truncated ${keptOriginalLines}->${keptLines} lines`);
  const note = parts.length > 0 ? ` | diff: ${parts.join(', ')}` : '';

  return {
    diff,
    ignored,
    totalLines: raw.split('\n').length,
    keptOriginalLines,
    keptLines,
    truncated,
    note,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const positional = [];
  let annotate = false;
  let scanSecretsOut = '';
  let chunkDir = '';
  let maxChunks = 4;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--annotate') {
      annotate = true;
    } else if (args[i] === '--scan-secrets' && args[i + 1]) {
      scanSecretsOut = args[++i];
    } else if (args[i] === '--chunk-dir' && args[i + 1]) {
      chunkDir = args[++i];
    } else if (args[i] === '--max-chunks' && args[i + 1]) {
      maxChunks = Number(args[++i]) || 4;
    } else {
      positional.push(args[i]);
    }
  }

  const [inFile, outFile, maxArg] = positional;
  if (!inFile || !outFile) {
    console.error('Usage: filter-diff.js <raw.diff> <out.diff> [maxLines] [--annotate] [--scan-secrets <findings.json>] [--chunk-dir <dir>] [--max-chunks <n>]');
    process.exit(2);
  }

  const raw = fs.readFileSync(inFile, 'utf8');
  const maxLines = maxArg ? Number(maxArg) : 500;
  let secretBlocked = false;

  if (scanSecretsOut) {
    const secrets = scanSecrets(raw);
    if (secrets.length > 0) {
      secretBlocked = true;
      const findings = secrets.slice(0, 20).map((s) => ({
        file: s.file,
        line: s.line,
        severity: 'BLOCKER',
        message: `Potential ${s.rule} detected (${s.maskedPreview}). Fix: remove hardcoded credential from code and rotate the exposed secret.`,
      }));
      fs.writeFileSync(scanSecretsOut, JSON.stringify({
        summary: `Blocked by deterministic secret scanner: ${secrets.length} potential credential(s) found before LLM review.`,
        confidence: 0,
        findings,
      }, null, 2));
    }
  }

  let res;
  let chunkCount = 1;
  if (chunkDir) {
    const chunked = chunkDiff(raw, maxLines, maxChunks, { annotate });
    fs.mkdirSync(chunkDir, { recursive: true });
    chunked.chunks.forEach((content, idx) => {
      fs.writeFileSync(path.join(chunkDir, `chunk-${String(idx + 1).padStart(3, '0')}.diff`), content);
    });
    chunkCount = chunked.chunks.length;
    fs.writeFileSync(outFile, chunked.chunks[0] || '');
    res = {
      totalLines: chunked.totalLines,
      keptOriginalLines: chunked.keptOriginalLines,
      keptLines: chunked.chunks.reduce((s, c) => s + c.split('\n').length, 0),
      ignored: chunked.ignored,
      truncated: chunked.truncated,
      note: chunked.note,
    };
  } else {
    res = filterDiff(raw, maxLines, { annotate });
    fs.writeFileSync(outFile, res.diff);
  }

  console.log(`Diff lines: raw=${res.totalLines} keptOriginal=${res.keptOriginalLines} final=${res.keptLines} ignored=${res.ignored.length} truncated=${res.truncated} chunks=${chunkCount} secretBlocked=${secretBlocked}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `diff_note=${res.note}\ntruncated=${res.truncated}\nchunk_count=${chunkCount}\nsecret_blocked=${secretBlocked}\n`
    );
  }
}

module.exports = { isIgnoredPath, scanSecrets, annotateDiff, chunkDiff, filterDiff };

