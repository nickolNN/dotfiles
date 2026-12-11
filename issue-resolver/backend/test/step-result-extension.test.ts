import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  STEP_RESULT_FILE,
  STEP_RESULT_SCHEMA,
  stepResultTool,
} from '../src/pi/step-result-extension';
import { sessionArgs, stepResultExtensionPath } from '../src/pi/rpc-spawn';

function workingDir(): string {
  return mkdtempSync(join(tmpdir(), 'step-result-'));
}

describe('step_result tool', () => {
  it('writes the verdict at the working-folder root', async () => {
    const dir = workingDir();
    const params = { status: 'pass', summary: 'did the thing' };

    await stepResultTool(dir).execute('call-1', params);

    const written = JSON.parse(readFileSync(join(dir, STEP_RESULT_FILE), 'utf-8'));
    expect(written).toEqual(params);
  });

  it('ends the run so no turn is paid after the deliverable', async () => {
    const result = await stepResultTool(workingDir()).execute('call-1', {
      status: 'fail',
      summary: 'broken',
    });

    expect(result.terminate).toBe(true);
  });

  it('takes no path, so the verdict cannot be aimed at a clone', () => {
    expect(Object.keys(STEP_RESULT_SCHEMA.properties)).not.toContain('path');
    expect(STEP_RESULT_SCHEMA.required).toEqual(['status', 'summary']);
  });

  it('accepts only the three verdicts the engine understands', () => {
    expect(STEP_RESULT_SCHEMA.properties.status.enum).toEqual([
      'pass',
      'fail',
      'blocked',
    ]);
  });

  it('passes a step-specific payload through untouched', async () => {
    const dir = workingDir();
    const execution = { mode: 'stages', stages: [{ index: 1, executors: 2 }] };

    await stepResultTool(dir).execute('call-1', {
      status: 'pass',
      summary: 'planned',
      execution,
    });

    const written = JSON.parse(readFileSync(join(dir, STEP_RESULT_FILE), 'utf-8'));
    expect(written.execution).toEqual(execution);
  });

  it('reports where it wrote so the caller can read it back', async () => {
    const dir = workingDir();

    const result = await stepResultTool(dir).execute('call-1', {
      status: 'pass',
      summary: 'x',
    });

    expect(result.details.path).toBe(join(dir, STEP_RESULT_FILE));
    expect(result.content[0].text).toContain('pass');
  });
});

describe('step_result wiring', () => {
  it('resolves to a file that exists', () => {
    const path = stepResultExtensionPath();

    expect(path).not.toBeNull();
    expect(existsSync(path as string)).toBe(true);
  });

  it('is passed to every step, not only to some', () => {
    const args = sessionArgs({});
    const index = args.indexOf(stepResultExtensionPath() as string);

    expect(index).toBeGreaterThan(0);
    expect(args[index - 1]).toBe('--extension');
  });
});
