#!/usr/bin/env node
/**
 * Median table of startup-bench results, one row per scenario × metric, one
 * column per build label (in the order the labels are given, or as found).
 *
 *   node scripts/perf/ab-summary.mjs <outdir> [label ...]
 *
 * Reads every <label>-runs.jsonl in <outdir> (startup-bench.ts --out).
 * Timed-out runs are counted, not averaged in.
 */
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

const [outDir, ...wanted] = process.argv.slice(2);
if(!outDir) {
  console.error('usage: node scripts/perf/ab-summary.mjs <outdir> [label ...]');
  process.exit(2);
}

const METRICS = ['splash', 'list', 'usable', 'openChat', 'tbtBoot', 'tbtAfter'];
const runs = [];
for(const file of readdirSync(outDir).filter((f) => f.endsWith('-runs.jsonl'))) {
  for(const line of readFileSync(join(outDir, file), 'utf8').split('\n')) {
    if(line.trim()) runs.push(JSON.parse(line));
  }
}

const labels = wanted.length ? wanted : [...new Set(runs.map((r) => r.label))];
const scenarios = [...new Set(runs.map((r) => r.scenario))];
const median = (values) => {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if(!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

const header = ['scenario', 'metric', ...labels];
if(labels.length === 2) header.push('Δ', 'Δ%');
const rows = [header];
for(const scenario of scenarios) {
  const of = (label) => runs.filter((r) => r.scenario === scenario && r.label === label);
  rows.push([scenario, 'runs', ...labels.map((label) => {
    const all = of(label);
    const timedOut = all.filter((r) => r.timedOut).length;
    return `${all.length}${timedOut ? ` (${timedOut} timed out)` : ''}`;
  })]);
  for(const metric of METRICS) {
    const values = labels.map((label) => median(of(label).filter((r) => !r.timedOut).map((r) => r[metric])));
    const row = [scenario, metric, ...values.map((v) => v ?? '-')];
    if(labels.length === 2 && values[0] != null && values[1] != null) {
      row.push(values[1] - values[0], values[0] ? `${Math.round((values[1] - values[0]) / values[0] * 100)}%` : '-');
    }
    rows.push(row);
  }
}

const widths = header.map((_, i) => Math.max(...rows.map((row) => String(row[i] ?? '').length)));
for(const row of rows) {
  console.log(row.map((cell, i) => String(cell ?? '').padEnd(widths[i])).join('  '));
}
