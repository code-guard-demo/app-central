'use strict';

const SEVERITIES = ['BLOCKER', 'WARNING', 'NIT'];
const MAX_FINDINGS = 20;
const INLINE_MARKER = '<!-- ai-review-inline -->';
const STICKY_MARKER = '<!-- ai-review -->';

// Model output is untrusted: stop it from spoofing our markers.
function sanitize(text) {
  return String(text).replace(/<!--/g, '&lt;!--').trim();
}

function extractJson(text) {
  const t = String(text).trim();
  const fenced = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  const candidate = fenced ? fenced[1] : t;
  try {
    return JSON.parse(candidate);
  } catch (_) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try { return JSON.parse(candidate.slice(start, end + 1)); } catch (_) { /* fall through */ }
    }
  }
  return undefined;
}

// Returns { ok, summary, confidence, findings, dropped, error }
function parseFindings(text) {
  const data = extractJson(text);
  if (data === undefined || data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'not a JSON object', findings: [], dropped: 0 };
  }
  if (typeof data.summary !== 'string' || !Array.isArray(data.findings)) {
    return { ok: false, error: 'missing summary or findings', findings: [], dropped: 0 };
  }
  const findings = [];
  let dropped = 0;
  for (const f of data.findings) {
    const valid =
      f && typeof f === 'object' &&
      typeof f.file === 'string' && f.file.length > 0 &&
      Number.isInteger(f.line) && f.line > 0 &&
      SEVERITIES.includes(f.severity) &&
      typeof f.message === 'string' && f.message.trim().length > 0;
    if (!valid || findings.length >= MAX_FINDINGS) { dropped++; continue; }
    findings.push({
      file: f.file.replace(/^\.?\//, ''),
      line: f.line,
      severity: f.severity,
      message: sanitize(f.message),
    });
  }
  const confidence = typeof data.confidence === 'number' && Number.isFinite(data.confidence)
    ? Math.max(0, Math.min(100, Math.round(data.confidence)))
    : (findings.length === 0 ? 90 : 50);
  return { ok: true, summary: sanitize(data.summary), confidence, findings, dropped };
}

/**
 * Computes AUTO_MERGE vs ESCALATE vs BLOCK using deterministic risk caps so
 * raw LLM confidence alone cannot force an unsafe merge.
 */
function evaluateDecision({
  findings = [],
  rawConfidence = 90,
  ciResult = 'success',
  truncated = false,
  touchesDb = false,
  threshold = 80,
  escalationTag = '@org/reviewer-oncall',
  dbEscalationTag = '@org/db-admins',
} = {}) {
  let effectiveConfidence = typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(100, Math.round(rawConfidence)))
    : 0;
  const reasons = [];

  const ciFailed = ciResult === 'failure';
  const hasBlocker = findings.some((f) => f.severity === 'BLOCKER');
  const hasWarning = findings.some((f) => f.severity === 'WARNING');

  if (ciFailed) {
    effectiveConfidence = 0;
    reasons.push('CI failed');
  }
  if (hasBlocker) {
    effectiveConfidence = 0;
    reasons.push('BLOCKER finding(s) present');
  }
  if (truncated) {
    effectiveConfidence = Math.min(effectiveConfidence, 50);
    reasons.push('diff truncated (> max_diff_lines)');
  }
  if (hasWarning) {
    effectiveConfidence = Math.min(effectiveConfidence, 75);
    reasons.push('WARNING finding(s) present');
  }
  if (effectiveConfidence <= threshold && reasons.length === 0) {
    reasons.push(`model confidence ${effectiveConfidence}% <= ${threshold}% threshold`);
  }

  let action = 'ESCALATE';
  if (ciFailed || hasBlocker) {
    action = 'BLOCK';
  } else if (effectiveConfidence > threshold) {
    action = 'AUTO_MERGE';
  }

  const escalateTo = action === 'ESCALATE'
    ? (touchesDb ? dbEscalationTag : escalationTag)
    : '';

  return {
    action,
    rawConfidence,
    effectiveConfidence,
    threshold,
    reasons,
    escalateTo,
  };
}

// Set of new-file line numbers visible in a unified-diff patch (RIGHT side).
function changedLines(patch) {
  const lines = new Set();
  if (!patch) return lines;
  let newLine = 0;
  for (const row of patch.split('\n')) {
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = parseInt(hunk[1], 10); continue; }
    if (newLine === 0) continue;
    if (row.startsWith('-')) continue;          // removed line: no new line number
    if (row.startsWith('\\')) continue;         // "\ No newline at end of file"
    lines.add(newLine);                         // '+' or context line
    newLine++;
  }
  return lines;
}

// diffMap: { path: Set<line> }. Splits findings into inline-able and the rest.
function partition(findings, diffMap) {
  const inline = [];
  const rest = [];
  for (const f of findings) {
    const set = diffMap[f.file];
    (set && set.has(f.line) ? inline : rest).push(f);
  }
  return { inline, rest };
}

function formatFinding(f) {
  return `**[${f.severity}]** \`${f.file}:${f.line}\`: ${f.message}`;
}

function renderSticky({ header, summary, inlineCount, rest, dropped, decision }) {
  const out = [STICKY_MARKER];
  if (header) out.push(header);
  out.push('', '## Summary', summary);
  if (decision) {
    const reasonStr = decision.reasons && decision.reasons.length > 0 ? ` — ${decision.reasons.join(', ')}` : '';
    const ccStr = decision.escalateTo ? ` — cc ${decision.escalateTo}` : '';
    out.push('', `**Decision:** \`${decision.action}\` (confidence: ${decision.effectiveConfidence}%${reasonStr})${ccStr}`);
  }
  if (inlineCount > 0) out.push('', `${inlineCount} finding(s) posted as inline comments.`);
  if (rest.length > 0) {
    out.push('', '## Findings');
    for (const f of rest) out.push(`- ${formatFinding(f)}`);
  }
  if (inlineCount === 0 && rest.length === 0) out.push('', 'No findings.');
  if (dropped > 0) out.push('', `_${dropped} malformed finding(s) were ignored._`);
  return out.join('\n');
}

function renderFallback({ header, raw, error }) {
  const clipped = String(raw).slice(0, 4000).replace(/```/g, "'''");
  return [
    STICKY_MARKER,
    header || '',
    '',
    `> Could not parse structured review output (${error}). Raw output below.`,
    '',
    '```',
    clipped,
    '```',
  ].join('\n');
}

function renderInline(f) {
  return `${INLINE_MARKER}\n${formatFinding(f).replace(/^\*\*\[/, '**[')}`;
}

/**
 * Merges parsed findings from multiple diff chunks, deduplicating findings on the
 * same file/line/severity and taking the conservative minimum confidence.
 */
function mergeFindings(parsedList) {
  const valid = (parsedList || []).filter((p) => p && p.ok);
  if (valid.length === 0) {
    return { ok: false, error: 'no valid chunk outputs', findings: [], dropped: 0 };
  }

  const seen = new Map();
  let dropped = 0;
  let minConfidence = 100;
  const summaries = [];

  for (const p of valid) {
    dropped += p.dropped || 0;
    if (typeof p.confidence === 'number') minConfidence = Math.min(minConfidence, p.confidence);
    if (p.summary && p.summary !== 'No issues found.' && !summaries.includes(p.summary)) {
      summaries.push(p.summary);
    }
    for (const f of p.findings || []) {
      const key = `${f.file}:${f.line}:${f.severity}`;
      if (!seen.has(key) && seen.size < MAX_FINDINGS) {
        seen.set(key, f);
      } else if (!seen.has(key)) {
        dropped++;
      }
    }
  }

  const findings = [...seen.values()].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
  );
  const summary = summaries.length > 0 ? summaries.join(' ') : 'No issues found.';
  return { ok: true, summary, confidence: minConfidence, findings, dropped };
}

/**
 * Combines primary and secondary provider reviews for dual-model consensus:
 * keeps corroborated findings (same file within ±2 lines) annotated with `[consensus]`,
 * preserves single-model BLOCKER/WARNING findings conservatively, and takes min confidence.
 */
function mergeConsensusFindings(primary, secondary, lineTolerance = 2) {
  if (!primary || !primary.ok) return secondary || { ok: false, error: 'both providers failed', findings: [], dropped: 0 };
  if (!secondary || !secondary.ok) return primary;

  const matchedSecondary = new Set();
  const merged = [];

  for (const f of primary.findings || []) {
    const matchIdx = (secondary.findings || []).findIndex(
      (s, i) => !matchedSecondary.has(i) && s.file === f.file && Math.abs(s.line - f.line) <= lineTolerance
    );
    if (matchIdx !== -1) {
      matchedSecondary.add(matchIdx);
      const s = secondary.findings[matchIdx];
      const higherSev = SEVERITIES.indexOf(s.severity) < SEVERITIES.indexOf(f.severity) ? s.severity : f.severity;
      merged.push({ ...f, severity: higherSev, message: `[consensus] ${f.message}` });
    } else if (f.severity !== 'NIT') {
      merged.push(f);
    }
  }

  (secondary.findings || []).forEach((s, i) => {
    if (!matchedSecondary.has(i) && s.severity !== 'NIT' && merged.length < MAX_FINDINGS) {
      merged.push(s);
    }
  });

  const findings = merged.slice(0, MAX_FINDINGS).sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
  );
  const confidence = Math.min(primary.confidence ?? 50, secondary.confidence ?? 50);
  const summary = findings.length === 0
    ? (primary.summary || 'No issues found.')
    : `${primary.summary} (Dual-model review: ${findings.length} finding(s).)`;

  return { ok: true, summary, confidence, findings, dropped: (primary.dropped || 0) + (secondary.dropped || 0) };
}

module.exports = {
  SEVERITIES, MAX_FINDINGS, INLINE_MARKER, STICKY_MARKER,
  parseFindings, evaluateDecision, changedLines, partition,
  renderSticky, renderFallback, renderInline,
  mergeFindings, mergeConsensusFindings,
};
