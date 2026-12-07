import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';import type { ExecutionPlan, StepExecutionResult } from '@issue-resolver/shared';
import { FakePiRunner } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import {
  runStagedResolve,
  type StagedResolveInput,
  type StagedResolveOptions,
} from '../src/workflow/staged-resolve';
import { ExecutionMode, PipelineStep, StepReportStatus } from '@issue-resolver/shared';
import { stepSkills } from '../src/pi/tool-policy';

const STEP: PipelineStep = 'resolve';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop() as string, { recursive: true, force: true });
  }
});

const input = (execution: ExecutionPlan): StagedResolveInput => ({
  containerName: 'issue-resolver-issue-1',
  execution,
  issueTitle: 'Fix bug',
  description: 'desc',
  jiraText: null,
  context: 'ctx',
  feedback: null,
  refinedPlan: 'plan',
  repoPaths: ['/workspaces/issue-1/app'],
  desiredResult: 'md',
  previousOutcome: null,
  attachmentPaths: [],
});

const options = (
  control?: InMemoryStepSessionRegistry,
): StagedResolveOptions => ({
  stepRunId: 'run-1',
  iterationId: 'iter-1',
  issueId: 'issue-1',
  ...(control ? { registry: control } : {}),
});

const pass = (summary: string): StepExecutionResult => ({
  step: STEP,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary },
  stdout: '',
  stderr: '',
});

const aborted = (summary: string): StepExecutionResult => ({
  step: STEP,
  exitCode: 1,
  report: { status: StepReportStatus.fail, summary },
  stdout: '',
  stderr: '',
  aborted: true,
});

const noReport = (): StepExecutionResult => ({
  step: STEP,
  exitCode: 0,
  report: null,
  stdout: '',
  stderr: '',
});

const twoStages: ExecutionPlan = {
  mode: ExecutionMode.stages,
  stages: [
    {
      index: 1,
      name: 'Сбор',
      task: 'собрать',
      executors: 2,
      decomposition: ['a', 'b'],
    },
    { index: 2, name: 'Починка', task: 'починить', executors: 1 },
  ],
};

const threeStages: ExecutionPlan = {
  mode: ExecutionMode.stages,
  stages: [
    { index: 1, name: 'One', task: 't1', executors: 1 },
    { index: 2, name: 'Two', task: 't2', executors: 1 },
    { index: 3, name: 'Three', task: 't3', executors: 1 },
  ],
};

describe('runStagedResolve — скиллы агентов этапа', () => {
  it('каждый агент получает allowlist resolve и routing-блок в промпте', async () => {
    const pi = new FakePiRunner();
    pi.enqueue(pass('s1w1'));
    pi.enqueue(pass('s1w2'));
    pi.enqueue(pass('s1coord'));
    pi.enqueue(pass('s2'));
    pi.enqueue(pass('final'));

    await runStagedResolve(pi, input(twoStages), options());

    expect(pi.calls).toHaveLength(5);
    for (const call of pi.calls) {
      expect(call.options?.skills).toEqual(stepSkills(PipelineStep.resolve));
      expect(call.prompt).toContain('Skills you have');
    }
    expect(pi.calls[0].prompt).toContain('skill("tdd")');
    expect(pi.calls[0].prompt).toContain('skill("verification-before-completion")');
    expect(pi.calls[0].prompt).toContain('Tests are the specification');
    expect(pi.calls[0].prompt).toContain('Read code with the lenses');
  });
});

describe('runStagedResolve — последовательные этапы', () => {
  it('этап1 исполнители → координатор этапа1 → этап2 → финальный lead; id со /stage/', async () => {
    const pi = new FakePiRunner();
    const control = new InMemoryStepSessionRegistry();
    pi.enqueue(pass('s1w1'));
    pi.enqueue(pass('s1w2'));
    pi.enqueue(pass('s1coord'));
    pi.enqueue(pass('s2'));
    pi.enqueue(pass('final'));

    const result = await runStagedResolve(pi, input(twoStages), options(control));

    expect(result.report?.summary).toBe('final');

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s1.w1',
      'run.run-1.s1.lead',
      'run.run-1.s2.w0',
      'run-1',
    ]);

    expect(pi.calls[0].prompt).toContain('NOT the lead');
    expect(pi.calls[0].prompt).toContain('Сбор');
    expect(pi.calls[0].prompt).toContain('.issue-stage-1-worker-1.json');
    expect(pi.calls[1].prompt).toContain('.issue-stage-1-worker-2.json');

    expect(pi.calls[2].prompt).toContain('Stage 1');
    expect(pi.calls[2].prompt).toContain('s1w1');
    expect(pi.calls[2].prompt).toContain('s1w2');
    expect(pi.calls[2].prompt).toContain('.issue-stage-1.json');
    expect(pi.calls[2].prompt).toContain('## Memory');
    expect(pi.calls[2].prompt).toContain('memory_search');
    expect(pi.calls[2].prompt).toContain('#decision');
    expect(pi.calls[2].prompt).not.toContain('.issue-worker-result-');

    expect(pi.calls[3].prompt).toContain('Починка');
    expect(pi.calls[3].prompt).toContain('.issue-stage-2.json');

    expect(pi.calls[4].prompt).toContain('LEAD');
    expect(pi.calls[4].prompt).toContain('s1coord');
    expect(pi.calls[4].prompt).toContain('s2');
    expect(pi.calls[4].prompt).not.toContain('report.md');
    expect(pi.calls[4].prompt).not.toContain('report.html');
    expect(pi.calls[4].prompt).toContain('.issue-step-result.json');
    expect(pi.calls[4].prompt).toContain('## Memory');
    expect(pi.calls[4].prompt).toContain('#decision');

    expect(control.listAgents('iter-1').map((agent) => agent.stage)).toEqual([
      1, 1, 1, 2, null,
    ]);
    expect(control.listAgents('iter-1')[0]).toMatchObject({
      id: 'run.run-1.s1.w0',
      role: 'worker',
      index: 1,
      label: 'Этап 1 · Исполнитель 1',
      stage: 1,
      stageName: 'Сбор',
    });
    expect(control.listAgents('iter-1')[2]).toMatchObject({
      id: 'run.run-1.s1.lead',
      role: 'coordinator',
      index: null,
      label: 'Этап 1 · Координатор',
      stage: 1,
      stageName: 'Сбор',
    });
    expect(control.listAgents('iter-1')[3]).toMatchObject({
      id: 'run.run-1.s2.w0',
      role: 'worker',
      index: 1,
      label: 'Этап 2 · Исполнитель 1',
      stage: 2,
      stageName: 'Починка',
    });
  });

  it('abort исполнителя этапа → сразу aborted; координатор и следующие этапы не стартуют', async () => {
    const pi = new FakePiRunner();
    pi.enqueue(aborted('boom'));
    pi.enqueue(pass('s1w2'));

    const result = await runStagedResolve(pi, input(twoStages), options());

    expect(result.aborted).toBe(true);
    expect(result.report).toEqual({ status: 'fail', summary: 'aborted' });
    expect(pi.calls).toHaveLength(2);
    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s1.w1',
    ]);
  });

  it('abort координатора этапа → финальный lead и следующие этапы не стартуют', async () => {
    const pi = new FakePiRunner();
    pi.enqueue(pass('s1w1'));
    pi.enqueue(pass('s1w2'));
    pi.enqueue(aborted('coord boom'));

    const result = await runStagedResolve(pi, input(twoStages), options());

    expect(result.aborted).toBe(true);
    expect(pi.calls).toHaveLength(3);
    expect(pi.calls[2].options?.stepRunId).toBe('run.run-1.s1.lead');
  });

  it('executors=1 этап = один вызов, отдельного исполнителя нет', async () => {
    const pi = new FakePiRunner();
    const execution: ExecutionPlan = {
      mode: ExecutionMode.stages,
      stages: [
        { index: 1, name: 'One', task: 't1', executors: 1 },
        { index: 2, name: 'Two', task: 't2' },
      ],
    };
    pi.enqueue(pass('stage1'));
    pi.enqueue(pass('stage2'));
    pi.enqueue(pass('final'));

    await runStagedResolve(pi, input(execution), options());

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s2.w0',
      'run-1',
    ]);
    expect(pi.calls[0].prompt).toContain('the only worker of stage 1');
    expect(pi.calls[0].prompt).not.toContain("Integrate the workers' changes");
  });

  it('саммари для координатора читаются из файлов отчётов, когда раннер не вернул report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-wave-files-'));
    dirs.push(dir);
    const write = (name: string, summary: string): void =>
      writeFileSync(
        join(dir, name),
        JSON.stringify({ status: 'pass', summary }),
        'utf8',
      );
    write('.issue-stage-1-worker-1.json', 'w1 из файла');
    write('.issue-stage-1-worker-2.json', 'w2 из файла');

    const pi = new FakePiRunner();
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());

    await runStagedResolve(pi, input(twoStages), {
      ...options(),
      hostWorkspaceDir: dir,
    });

    expect(pi.calls[2].prompt).toContain('`.issue-stage-1-worker-1.json`: w1 из файла');
    expect(pi.calls[2].prompt).toContain('`.issue-stage-1-worker-2.json`: w2 из файла');
    expect(pi.calls[2].prompt).not.toContain('(see ');
    expect(pi.calls[4].prompt).toContain('`.issue-stage-1.json`: (see .issue-stage-1.json)');
  });
});

describe('runStagedResolve — один этап (волна без координатора этапа)', () => {
  const wave: ExecutionPlan = {
    mode: ExecutionMode.stages,
    stages: [
      {
        index: 1,
        name: 'Волна',
        task: 'сделать',
        executors: 2,
        decomposition: ['a', 'b'],
      },
    ],
  };

  it('исполнители → финальный lead; координатора этапа нет, lead видит воркеров', async () => {
    const pi = new FakePiRunner();
    const control = new InMemoryStepSessionRegistry();
    pi.enqueue(pass('w1'));
    pi.enqueue(pass('w2'));
    pi.enqueue(pass('final'));

    const result = await runStagedResolve(pi, input(wave), options(control));

    expect(result.report?.summary).toBe('final');
    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s1.w1',
      'run-1',
    ]);
    expect(pi.calls[2].prompt).toContain('## Wave workers');
    expect(pi.calls[2].prompt).toContain('`.issue-stage-1-worker-1.json`: w1');
    expect(pi.calls[2].prompt).toContain('`.issue-stage-1-worker-2.json`: w2');
    expect(pi.calls[2].prompt).not.toContain('No stage reports');
    expect(pi.calls[2].prompt).not.toContain('`.issue-stage-1.json`');
    expect(control.listAgents('iter-1').map((agent) => agent.role)).toEqual([
      'worker',
      'worker',
      'coordinator',
    ]);
  });

  it('abort исполнителя волны → сразу aborted; финальный lead не стартует', async () => {
    const pi = new FakePiRunner();
    pi.enqueue(pass('w1'));
    pi.enqueue(aborted('boom'));

    const result = await runStagedResolve(pi, input(wave), options());

    expect(result.aborted).toBe(true);
    expect(pi.calls).toHaveLength(2);
  });
});

describe('runStagedResolve — resume по файлам исходов этапов', () => {
  const writeOutcome = (dir: string, index: number, summary: string): void =>
    writeFileSync(
      join(dir, `.issue-stage-${index}.json`),
      JSON.stringify({ status: 'pass', summary }),
      'utf8',
    );

  it('этапы 1–2 готовы → исполняется только этап 3 и финальный lead; исходы 1–2 переданы', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-wave-resume-'));
    dirs.push(dir);
    writeOutcome(dir, 1, 'этап1 готов');
    writeOutcome(dir, 2, 'этап2 готов');

    const pi = new FakePiRunner();
    pi.enqueue(noReport());
    pi.enqueue(noReport());

    await runStagedResolve(pi, input(threeStages), {
      ...options(),
      hostWorkspaceDir: dir,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s3.w0',
      'run-1',
    ]);
    expect(pi.calls[1].prompt).toContain('`.issue-stage-1.json`: этап1 готов');
    expect(pi.calls[1].prompt).toContain('`.issue-stage-2.json`: этап2 готов');
    expect(pi.calls[1].prompt).toContain('`.issue-stage-3.json`: (see .issue-stage-3.json)');
  });

  it('все этапы готовы → запускается только финальный lead (ни одного этапа)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-wave-resume-all-'));
    dirs.push(dir);
    writeOutcome(dir, 1, 'готов1');
    writeOutcome(dir, 2, 'готов2');
    writeOutcome(dir, 3, 'готов3');

    const pi = new FakePiRunner();
    pi.enqueue(noReport());

    await runStagedResolve(pi, input(threeStages), {
      ...options(),
      hostWorkspaceDir: dir,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual(['run-1']);
    expect(pi.calls[0].prompt).toContain('`.issue-stage-1.json`: готов1');
    expect(pi.calls[0].prompt).toContain('`.issue-stage-3.json`: готов3');
  });

  it('нет файлов исходов → все этапы с 1 (поведение не изменилось)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-wave-resume-empty-'));
    dirs.push(dir);

    const pi = new FakePiRunner();
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());

    await runStagedResolve(pi, input(threeStages), {
      ...options(),
      hostWorkspaceDir: dir,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s2.w0',
      'run.run-1.s3.w0',
      'run-1',
    ]);
  });

  it('испорченный файл этапа → этап считается незавершённым и перезапускается', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-wave-resume-bad-'));
    dirs.push(dir);
    writeFileSync(join(dir, '.issue-stage-1.json'), '{ not json', 'utf8');

    const pi = new FakePiRunner();
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());

    await runStagedResolve(pi, input(threeStages), {
      ...options(),
      hostWorkspaceDir: dir,
    });

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s2.w0',
      'run.run-1.s3.w0',
      'run-1',
    ]);
  });

  it('без hostWorkspaceDir → все этапы с 1 (in-memory фейки не ломаются)', async () => {
    const pi = new FakePiRunner();
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());
    pi.enqueue(noReport());

    await runStagedResolve(pi, input(threeStages), options());

    expect(pi.calls.map((call) => call.options?.stepRunId)).toEqual([
      'run.run-1.s1.w0',
      'run.run-1.s2.w0',
      'run.run-1.s3.w0',
      'run-1',
    ]);
  });
});