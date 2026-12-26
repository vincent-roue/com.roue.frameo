'use strict';
const spec = require('../settings/diagnostic-spec');
const select = (options, value) => options.includes(value) ? value : null;
const safeCode = value => select(spec.codes, value) || 'UNKNOWN_ERROR';
const bounded = (value, limit) => Number.isInteger(value) && value >= 0 && value <= limit;

// Convert every row into a new, closed record. No free text, configuration,
// frame identifiers or date-derived attempt identifiers cross this boundary.
function cleanSteps(trace) {
  const steps = [];
  if (!Array.isArray(trace)) return steps;
  for (const step of trace.slice(0, spec.maxSteps)) {
    if (!step || !spec.phases.includes(step.phase) || !spec.outcomes.includes(step.outcome)
        || !bounded(step.ms, spec.maxStepMs)) continue;
    steps.push({ phase: step.phase, outcome: step.outcome, ms: step.ms,
      route: select(spec.routes, step.route),
      infoType: step.phase === 'getInfo' ? select(spec.infoTypes, step.infoType) : null,
      dimensions: step.phase === 'getInfo' ? select(spec.dimensions, step.dimensions) : null });
  }
  return steps;
}
function cleanAttempts(rows) {
  const result = [];
  if (!Array.isArray(rows)) return result;
  for (const row of rows.slice(-spec.maxAttempts)) {
    try {
      if (!row || !['pair', 'resume'].includes(row.action) ||
          !['confirmed', 'partial', 'failed'].includes(row.status) ||
          !bounded(row.ms, spec.maxAttemptMs)) continue;
      result.push({ action: row.action, status: row.status, ms: row.ms,
        errorCode: row.errorCode === null ? null : safeCode(row.errorCode),
        steps: cleanSteps(row.steps) });
    } catch { /* A bad sample cannot break the report. */ }
  }
  return result;
}
class PairingDiagnostics {
  #recent = [];
  #log;
  constructor(log) { this.#log = log; }
  record(action, duration, error, partial, trace) {
    const [row] = cleanAttempts([{ action, ms: Math.min(spec.maxAttemptMs, Math.round(duration)),
      status: partial ? 'partial' : error ? 'failed' : 'confirmed', errorCode: error, steps: trace }]);
    if (!row) return;
    this.#recent.push(row);
    if (this.#recent.length > spec.maxAttempts) this.#recent.shift();
    const phases = row.steps.map(s => [s.phase, s.route, s.outcome, s.infoType, s.dimensions, s.ms + 'ms'].filter(Boolean).join('/'));
    const summary = [row.action, row.status, row.errorCode, row.ms + 'ms', ...phases].filter(Boolean).join(' ');
    this.#log?.('Frameo ' + summary);
  }
  snapshot() { return cleanAttempts(this.#recent); }
}
module.exports = { PairingDiagnostics, cleanAttempts, safeCode };
