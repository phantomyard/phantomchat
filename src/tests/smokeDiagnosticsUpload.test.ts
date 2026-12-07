import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {load} from 'js-yaml';

// smoke-diagnostics.mjs writes failure screenshots under this folder; they die
// with the runner unless every job that runs a smoke uploads it on failure.
const ARTIFACTS = '.channel-build/smoke-artifacts/';

type Step = {name?: string; run?: string; uses?: string; if?: string; with?: Record<string, unknown>};
type Workflow = {jobs: Record<string, {steps: Step[]}>};

const read = (file: string): Workflow =>
  load(readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')) as Workflow;

const cases: Array<[string, string]> = [
  ['app-release.yml', 'linux'],
  ['app-release.yml', 'macos-package'],
  ['app-release.yml', 'windows'],
  ['pwa-promote.yml', Object.keys(read('pwa-promote.yml').jobs).find(job =>
    read('pwa-promote.yml').jobs[job].steps.some(step => step.run?.includes('browser-smoke.mjs')))!],
];

describe('smoke failure diagnostics are preserved', () => {
  it.each(cases)('%s job %s uploads smoke artifacts after its last smoke, on failure', (file, job) => {
    const steps = read(file).jobs[job].steps;
    const lastSmoke = steps.map(step => /smoke\.mjs/.test(step.run ?? '')).lastIndexOf(true);
    expect(lastSmoke).toBeGreaterThanOrEqual(0);
    const upload = steps.findIndex(step =>
      step.uses?.startsWith('actions/upload-artifact@') && step.with?.path === ARTIFACTS);
    expect(upload).toBeGreaterThan(lastSmoke);
    expect(steps[upload].if).toBe('failure()');
    expect(steps[upload].with?.['if-no-files-found']).toBe('ignore');
  });
});
