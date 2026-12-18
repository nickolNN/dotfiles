import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Iteration, SSEEvent, StepExecutionResult, StepReport } from '@issue-resolver/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { eq } from 'drizzle-orm';
import { issues, iterations, stepRuns, stepOutputs } from '../src/db/schema';
import { stepExcludeTools, stepSkills } from '../src/pi/tool-policy';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import {
  FakePiRunner,
  type PiRunOptions,
} from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import {
  archiveReportArtifacts,
  archiveReportSession,
  isManagerRunActive,
  lastManagerFailed,
  observedModelFor,
  managerModelFor,
  reportWarningsFor,
  runIssueIteration,
  runManagerAgent,
  spawnManagerAgent,
  type IterationRunDeps,
  type ManagerRunDeps,
} from '../src/workflow/run-iteration.service';
import type { IterationTerminalOutcome } from '../src/workflow/iteration/contracts';
import { STEP_FAILURE_TEXT } from '../src/workflow/step-failure';
import { PipelineStep, StepReportStatus, TaskStatus, StepRunStatus, parseStepReport } from '@issue-resolver/shared';

const NOW = '2026-06-01T00:00:00.000Z';

const pass = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: `${step} ok` },
  stdout: `${step} out`,
  stderr: '',
});

const SELF_CONTAINED_HTML = [
  '<!doctype html>',
  '<html lang="ru"><head><meta charset="utf-8">',
  '<style>body{background:#0d1117;color:#e6edf3;font-family:system-ui,sans-serif}</style>',
  '</head><body>',
  '<h1>Отчёт</h1>',
  '<img alt="screenshot" src="data:image/png;base64,iVBORw0KGgo=">',
  '</body></html>',
].join('\n');

class ReportStubPi extends FakePiRunner {
  constructor(
    private readonly root: string,
    private readonly files: Record<string, string>,
  ) {
    super();
  }

  override run(
    containerName: string,
    prompt: string,
    options?: PiRunOptions,
  ): Promise<StepExecutionResult> {
    const result = super.run(containerName, prompt, options);
    if (options?.stepRunId?.endsWith('.manager') && options.issueId) {
      const dir = join(this.root, options.issueId);
      mkdirSync(dir, { recursive: true });
      for (const [name, content] of Object.entries(this.files)) {
        writeFileSync(join(dir, name), content, 'utf8');
      }
    }
    return result;
  }
}

class ObservedModelReportPi extends ReportStubPi {
  constructor(
    root: string,
    private readonly observed: string,
  ) {
    super(root, { 'report.md': `# Отчёт\nПровайдер: ${observed}\n` });
  }

  override async run(
    containerName: string,
    prompt: string,
    options?: PiRunOptions,
  ): Promise<StepExecutionResult> {
    const result = await super.run(containerName, prompt, options);
    if (options?.stepRunId?.endsWith('.manager')) {
      result.stats = {
        model: this.observed,
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: null,
        contextUsage: null,
      };
    }
    return result;
  }
}

function externalReferences(html: string): string[] {
  const found: string[] = [];
  const patterns: RegExp[] = [
    /(?:src|href)\s*=\s*["']https?:\/\/[^"']+/gi,
    /@import\s+url\(\s*["']?https?:\/\//gi,
    /url\(\s*["']?https?:\/\//gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      found.push(match[0]);
    }
  }
  return found;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-report-agent-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeDeps(pi: FakePiRunner): IterationRunDeps {
  return {
    container: new FakeContainerController(),
    git: new FakeGitService(),
    mr: new FakeMrClient(),
    pi,
    sse: new InMemorySseHub(),
    control: new InMemoryStepSessionRegistry(),
  };
}

function seedIteration(
  db: Db,
  steps: PipelineStep[] = ['resolve'],
): { issueId: string; iteration: Iteration } {
  const issueId = randomUUID();
  const iterationId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Report интеграция',
      jira_issue_url: null,
      pipeline_steps: steps,
      container_name: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  const iteration: Iteration = {
    id: iterationId,
    issue_id: issueId,
    number: 1,
    context: 'ctx',
    review_context: '',
    is_review_need: false,
    steps,
    status: TaskStatus.pending,
    created_at: NOW,
    updated_at: NOW,
  };
  db.insert(iterations).values(iteration).run();
  return { issueId, iteration };
}

function seedResolveReport(
  db: Db,
  issueId: string,
  iteration: Iteration,
  summary: string,
): void {
  const resolveRunId = randomUUID();
  db.insert(stepRuns)
    .values({
      id: resolveRunId,
      issue_id: issueId,
      iteration_id: iteration.id,
      step: 'resolve',
      attempt: 1,
      status: 'success',
      context: '',
      feedback: null,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.insert(stepOutputs)
    .values({
      id: randomUUID(),
      step_run_id: resolveRunId,
      report: JSON.stringify({
        status: 'pass',
        summary,
        changeClass: 'code',
        findings: [
          { severity: 'major', description: 'Кнопка не кликалась' },
          { severity: 'minor', description: 'Мелкий отступ' },
        ],
        decisions: ['Выбран grid'],
      }),
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  db.update(iterations)
    .set({ status: TaskStatus.completed })
    .where(eq(iterations.id, iteration.id))
    .run();
}

async function settleManager(
  root: string,
  db: Db,
  issueId: string,
  iteration: Iteration,
  files: Record<string, string>,
): Promise<{ status: string | null; report: StepReport | null }> {
  const pi = new ReportStubPi(root, files);
  await runManagerAgent(
    {
      pi,
      sse: new InMemorySseHub(),
      control: new InMemoryStepSessionRegistry(),
      workspaceRoot: root,
      db,
    },
    {
      issueId,
      containerName: 'c',
      hostDir: join(root, issueId),
      issueTitle: 'Report интеграция',
      description: '',
      repoPaths: [],
      iterationId: iteration.id,
      iterationNumber: 1,
      iterationStatus: 'completed',
    },
  );
  const managerRun = db
    .select()
    .from(stepRuns)
    .all()
    .find((row) => row.step === 'manager');
  const output = db
    .select()
    .from(stepOutputs)
    .all()
    .find((row) => row.step_run_id === managerRun?.id);
  return {
    status: managerRun?.status ?? null,
    report: parseStepReport(output?.report ?? ''),
  };
}

async function runOnce(
  db: Db,
  deps: IterationRunDeps,
  issueId: string,
  iteration: Iteration,
): Promise<void> {
  await runIssueIteration(db, deps, {
    issue: { id: issueId, title: 'Report интеграция', pipelineSteps: ['resolve'] },
    iteration: {
      id: iteration.id,
      issueId,
      number: iteration.number,
      context: iteration.context,
      steps: iteration.steps,
    },
    repositories: [],
    repoWorkspaces: [],
  });
}

function reportCall(pi: FakePiRunner, issueId: string) {
  return pi.calls.find(
    (call) => call.options?.stepRunId === `issue.${issueId}.manager`,
  );
}

function outcomeFor(
  deps: IterationRunDeps,
  issueId: string,
  iteration: Iteration,
): IterationTerminalOutcome {
  return {
    issueId,
    iterationId: iteration.id,
    issueTitle: 'Report интеграция',
    iterationNumber: iteration.number,
    iterationStatus: 'completed',
    iterationCount: iteration.number,
    workspaceHostDir: join(deps.workspaceRoot ?? '', issueId),
    workspaceContainerPath: `/workspaces/${issueId}`,
    containerName: `issue-resolver-${issueId}`,
    repoPaths: [],
    pipelineSteps: ['resolve'],
  };
}

describe('manager-агент — интеграция (F22–F25)', () => {
  it('F22: пустые narratives → report.md/html всё равно создаются, fallback на engine-сводку', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    const pi = new ReportStubPi(root, {
      'report.md': '# Report\n\nNo agent narratives available.\n',
      'report.html': SELF_CONTAINED_HTML,
    });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('manager'));

    await runOnce(db, deps, issueId, iteration);
    expect(reportCall(pi, issueId)).toBeDefined();
    await spawnManagerAgent(db, deps, outcomeFor(deps, issueId, iteration));

    const call = reportCall(pi, issueId);
    expect(call).toBeDefined();
    expect(call!.prompt).toContain('You are the task manager');
    expect(call!.prompt).toContain('resolve ok');
    expect(call!.prompt).toContain('WRITE it to \`report.md\`');
    expect(existsSync(join(root, issueId, 'report.json'))).toBe(true);

    const wsDir = join(root, issueId);
    expect(existsSync(join(wsDir, 'report.md'))).toBe(true);
    expect(existsSync(join(wsDir, 'report.html'))).toBe(true);
    expect(existsSync(join(wsDir, 'report-1.md'))).toBe(true);
  });

  it('F23: частичная итерация → промпт видит доступные narratives и отчёт собирается', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    const narrativesDir = join(root, issueId, 'iterations', '1');
    mkdirSync(narrativesDir, { recursive: true });
    writeFileSync(
      join(narrativesDir, '.resolve.md'),
      '# Plan\nРешение: панель через grid.\n',
      'utf8',
    );

    const pi = new ReportStubPi(root, { 'report.md': '# Report\n' });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue(pass('resolve'));
    pi.enqueue(pass('manager'));

    await runOnce(db, deps, issueId, iteration);
    await spawnManagerAgent(db, deps, outcomeFor(deps, issueId, iteration));

    const call = reportCall(pi, issueId);
    expect(call).toBeDefined();
    expect(call!.prompt).toContain('iterations/1/.resolve.md');
    expect(call!.prompt).toContain('Решение: панель через grid.');

    expect(existsSync(join(root, issueId, 'report.md'))).toBe(true);
    expect(existsSync(join(narrativesDir, '.resolve.md'))).toBe(true);
  });

  it('F24: менеджер write-only — tools [write], artifact-style, свой systemAppend', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, { 'report.md': '# ok\n' });

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Много итераций',
        description: '',
        repoPaths: [],
      },
    );

    const call = reportCall(pi, issueId);
    expect(call).toBeDefined();
    expect(call!.options?.tools).toEqual(['write']);
    expect(call!.options?.skills).toEqual(stepSkills(PipelineStep.manager));
    expect(call!.options?.systemAppend).toContain('task manager');
    expect(call!.options?.excludeTools).toEqual(stepExcludeTools());
  });

  it('F25b: модель не отвечала в прогоне отчёта → прогон failed даже при наличии report.md', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);

    class SilentModelReportPi extends ReportStubPi {
      constructor() {
        super(root, { 'report.md': '# Отчёт без модели\n' });
      }

      override async run(
        containerName: string,
        prompt: string,
        options?: PiRunOptions,
      ): Promise<StepExecutionResult> {
        const result = await super.run(containerName, prompt, options);
        return options?.stepRunId?.endsWith('.manager')
          ? { ...result, modelReplied: false }
          : result;
      }
    }

    const deps: ManagerRunDeps = {
      pi: new SilentModelReportPi(),
      sse: new InMemorySseHub(),
      control: new InMemoryStepSessionRegistry(),
      workspaceRoot: root,
      db,
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runManagerAgent(deps, {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(lastManagerFailed(issueId)).toBe(true);
    const run = db
      .select()
      .from(stepRuns)
      .all()
      .find((entry) => entry.status === StepRunStatus.failed);
    expect(run?.feedback).toContain(STEP_FAILURE_TEXT.no_model_reply);
  });

  it('F25: страница самодостаточна даже при враждебном markdown', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const hostile = [
      '# Отчёт',
      '',
      '![внешняя](https://cdn.example.com/x.png)',
      '',
      '[payload](javascript:alert(1))',
      '',
      '<script src="https://cdn.example.com/x.js"></script>',
      '',
      '![своя](screenshots/shot.png)',
    ].join('\n');
    const pi = new ReportStubPi(root, {
      'report.md': hostile,
      'report.json': JSON.stringify({ verdict: 'pass', title: 'Отчёт' }),
    });
    pi.enqueue(pass('resolve'));

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
      },
    );

    const html = readFileSync(join(root, issueId, 'report.html'), 'utf8');
    expect(html).toContain('<style>');
    expect(html).toContain('class="shot"');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<script src');
    expect(html).not.toContain('src="https:');
    expect(externalReferences(html)).toEqual([]);
    expect(
      externalReferences('<script src="https://cdn.example.com/x.js"></script>'),
    ).toHaveLength(1);
  });

  it('F26: прошлые report.md/html архивируются, engine-отчёт пишется заново', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);

    const wsDir = join(root, issueId);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'report.md'), '# СТАРЫЙ\n', 'utf8');
    writeFileSync(join(wsDir, 'report.html'), '<html>старый</html>', 'utf8');

    const pi = new ReportStubPi(root, {
      'report.md': '# Новый отчёт\n\n## Итог\nГотово.\n',
    });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue(pass('resolve'));

    await runOnce(db, deps, issueId, iteration);

    expect(readFileSync(join(wsDir, 'report.md'), 'utf8')).toContain('## Итог');
    expect(existsSync(join(wsDir, 'report.html'))).toBe(true);
    const doc = JSON.parse(readFileSync(join(wsDir, 'report.json'), 'utf8'));
    expect(doc.verdict).toBe('pass');
    const stamps = readdirSync(join(wsDir, 'reports'));
    expect(stamps).toHaveLength(1);
    const archived = join(wsDir, 'reports', stamps[0]);
    expect(readFileSync(join(archived, 'report.md'), 'utf8')).toBe('# СТАРЫЙ\n');
    expect(readFileSync(join(archived, 'report.html'), 'utf8')).toBe(
      '<html>старый</html>',
    );
  });

  it('F29: утечка id модели в артефакт → warnings + console.warn, файл не правится', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    const model = 'provider1/leaky-model-x1';
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': `# Отчёт\nМодель: ${model}\n`,
      'report.json': JSON.stringify({ subtitle: model }),
    });
    pi.enqueue(pass('resolve'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
        model,
      },
    );

    expect(reportWarningsFor(issueId)).toEqual([
      'model id leaked into report.md',
      'model id leaked into report.json',
    ]);
    expect(warn).toHaveBeenCalledWith(
      'model id leaked into report artifacts',
      expect.objectContaining({ issueId }),
    );
    expect(readFileSync(join(root, issueId, 'report.md'), 'utf8')).toContain(
      model,
    );
    warn.mockRestore();
  });

  it('F30: чистый отчёт → предупреждений нет', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': '# Отчёт без идентификатора\n',
      'report.html': SELF_CONTAINED_HTML,
    });
    pi.enqueue(pass('resolve'));

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
        model: 'provider1/leaky-model-x1',
      },
    );

    expect(reportWarningsFor(issueId)).toEqual([]);
  });

  it('F31: чужой id модели в артефакте → model-like warning (слой 2, без input.model)', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': '# Отчёт\nПровайдер: provider2/deepseek-x\n',
      'report.json': JSON.stringify({ verdict: 'pass' }),
    });
    pi.enqueue(pass('resolve'));

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
      },
    );

    expect(reportWarningsFor(issueId)).toEqual([
      'model-like id leaked into report.md',
    ]);
  });

  it('F32: легальный текст (signal store model, модель данных) → без warning', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': [
        '# Отчёт',
        'Модель данных: нормализованная схема.',
        'signal store model',
        'model view',
        '',
      ].join('\n'),
      'report.html': SELF_CONTAINED_HTML,
    });
    pi.enqueue(pass('resolve'));

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      {
        issueId,
        containerName: 'c',
        hostDir: join(root, issueId),
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
        model: 'provider1/clean-ish-model',
      },
    );

    expect(reportWarningsFor(issueId)).toEqual([]);
  });

  it('F33: строка старта несёт trigger и timestamp', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': '# ok\n',
      'report.html': SELF_CONTAINED_HTML,
    });
    pi.enqueue(pass('resolve'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runManagerAgent(
        {
          pi,
          sse: new InMemorySseHub(),
          control: new InMemoryStepSessionRegistry(),
          workspaceRoot: root,
          db,
        },
        {
          issueId,
          containerName: 'c',
          hostDir: join(root, issueId),
          issueTitle: 'Report интеграция', description: '', repoPaths: [],
          trigger: 'post-iteration',
        },
      );

      const lines = logSpy.mock.calls.map((call) => String(call[0]));
      expect(
        lines.some(
          (line) =>
            line.includes('manager agent started:') &&
            line.includes('trigger=post-iteration') &&
            /at=\d{4}-\d{2}-\d{2}T/.test(line),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('F34: stats.model → observedModel (игла точного слоя), running.model остаётся null', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ObservedModelReportPi(root, 'provider9/x');
    const sse = new InMemorySseHub();
    const events: SSEEvent[] = [];
    sse.subscribeByIssue(issueId, (event) => events.push(event));

    await runManagerAgent(
      {
        pi,
        sse,
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      { issueId, containerName: 'c', hostDir: join(root, issueId), issueTitle: 'Report интеграция', description: '', repoPaths: [] },
    );

    const running = events.find(
      (event) =>
        event.type === 'step_status' && String(event.data).includes('"running"'),
    );
    expect(JSON.parse(String(running?.data)).model).toBeNull();

    expect(observedModelFor(issueId)).toBe('provider9/x');
    expect(reportWarningsFor(issueId, join(root, issueId))).toEqual([
      'model id leaked into report.md',
    ]);
  });

  it('F35: чтение прошлого отчёта из tool_use → anchored on previous report', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': '# ok\n',
      'report.html': SELF_CONTAINED_HTML,
    });
    pi.enqueue({
      ...pass('manager'),
      events: [
        {
          type: 'tool_use',
          toolCallId: 'a1',
          toolName: 'read',
          args: { file_path: 'reports/2026-10-23T09:26:39.028Z/report.md' },
        },
        {
          type: 'tool_use',
          toolCallId: 'a2',
          toolName: 'bash',
          args: { command: 'cat .iteration-results/9e48/report.html' },
        },
      ],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      { issueId, containerName: 'c', hostDir: join(root, issueId), issueTitle: 'Report интеграция', description: '', repoPaths: [] },
    );

    expect(reportWarningsFor(issueId, join(root, issueId))).toEqual([
      'anchored on previous report: reports/2026-10-23T09:26:39.028Z/report.md',
    ]);
    expect(warn).toHaveBeenCalledWith(
      'model id leaked into report artifacts',
      expect.objectContaining({
        warnings: [
          'anchored on previous report: reports/2026-10-23T09:26:39.028Z/report.md',
        ],
      }),
    );
    warn.mockRestore();
  });

  it('F36: легальные источники (report-1.md, .resolve.md) → без anchoring warning', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db);
    mkdirSync(join(root, issueId), { recursive: true });
    const pi = new ReportStubPi(root, {
      'report.md': '# ok\n',
      'report.html': SELF_CONTAINED_HTML,
    });
    pi.enqueue({
      ...pass('manager'),
      events: [
        {
          type: 'tool_use',
          toolCallId: 'b1',
          toolName: 'read',
          args: { file_path: '.iteration-results/9e48/report-2.md' },
        },
        {
          type: 'tool_use',
          toolCallId: 'b2',
          toolName: 'read',
          args: { path: 'iterations/1/.resolve.md' },
        },
        {
          type: 'tool_use',
          toolCallId: 'b3',
          toolName: 'read',
          args: { path: '.issue-step-result.json' },
        },
      ],
    });

    await runManagerAgent(
      {
        pi,
        sse: new InMemorySseHub(),
        control: new InMemoryStepSessionRegistry(),
        workspaceRoot: root,
        db,
      },
      { issueId, containerName: 'c', hostDir: join(root, issueId), issueTitle: 'Report интеграция', description: '', repoPaths: [] },
    );

    expect(reportWarningsFor(issueId, join(root, issueId))).toEqual([]);
  });

  it('F37: managerModelFor — report-ключ, иначе модель итерации (единый источник)', () => {
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db);

    expect(managerModelFor(db, issueId, iteration.id)).toBeUndefined();
    expect(managerModelFor(db, issueId)).toBeUndefined();

    db.update(iterations)
      .set({ model: 'iteration-model-y', status: 'completed' })
      .where(eq(iterations.id, iteration.id))
      .run();

    expect(managerModelFor(db, issueId, iteration.id)).toBe('iteration-model-y');
    expect(managerModelFor(db, issueId)).toBe('iteration-model-y');

    db.update(issues)
      .set({ step_models: { resolve: 'x', manager: 'report-model-z' } })
      .where(eq(issues.id, issueId))
      .run();
    expect(managerModelFor(db, issueId, iteration.id)).toBe('report-model-z');
    expect(managerModelFor(db, issueId)).toBe('report-model-z');
  });

  it('F38: opt-in прогон отчёта берёт модель итерации', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db);
    db.update(iterations)
      .set({ model: 'iteration-model-y' })
      .where(eq(iterations.id, iteration.id))
      .run();
    const pi = new ReportStubPi(root, {
      'report.md': '# ok\n',
      'report.html': SELF_CONTAINED_HTML,
    });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue(pass('manager'));

    await spawnManagerAgent(db, deps, outcomeFor(deps, issueId, iteration));

    expect(reportCall(pi, issueId)?.options?.model).toBe('iteration-model-y');
  });

  it('F27: падение агента → старый отчёт только в архиве, в корне пусто', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    const wsDir = join(root, issueId);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'report.md'), '# СТАРЫЙ\n', 'utf8');

    class FailingReportPi extends FakePiRunner {
      override run(
        containerName: string,
        prompt: string,
        options?: PiRunOptions,
      ) {
        if (options?.stepRunId?.endsWith('.manager')) {
          return Promise.reject(new Error('report boom'));
        }
        return super.run(containerName, prompt, options);
      }
    }
    const pi = new FailingReportPi();
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await spawnManagerAgent(db, deps, outcomeFor(deps, issueId, iteration));

      expect(existsSync(join(wsDir, 'report.md'))).toBe(false);
      expect(existsSync(join(wsDir, 'report.json'))).toBe(true);
      const stamps = readdirSync(join(wsDir, 'reports'));
      expect(stamps).toHaveLength(1);
      expect(
        readFileSync(join(wsDir, 'reports', stamps[0], 'report.md'), 'utf8'),
      ).toBe('# СТАРЫЙ\n');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('F30: второй прогон поверх активного не архивирует корень и не спавнит агента', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId } = seedIteration(db, ['resolve']);
    const wsDir = join(root, issueId);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'report.md'), '# СТАРЫЙ\n', 'utf8');

    const releases: Array<() => void> = [];
    class PendingReportPi extends FakePiRunner {
      override run(
        containerName: string,
        prompt: string,
        options?: PiRunOptions,
      ) {
        if (options?.stepRunId?.endsWith('.manager')) {
          return new Promise<StepExecutionResult>((resolve) => {
            releases.push(() =>
              resolve({
                step: 'manager',
                exitCode: 0,
                report: null,
                stdout: '',
                stderr: '',
                aborted: false,
              } as unknown as StepExecutionResult),
            );
          });
        }
        return super.run(containerName, prompt, options);
      }
    }

    const pi = new PendingReportPi();
    const deps: ManagerRunDeps = {
      pi,
      sse: new InMemorySseHub(),
      control: new InMemoryStepSessionRegistry(),
      workspaceRoot: root,
      db,
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = runManagerAgent(deps, {
        issueId,
        containerName: 'c',
        hostDir: wsDir,
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
        trigger: 'post-iteration',
      });
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      expect(isManagerRunActive(issueId)).toBe(true);
      const stamps = readdirSync(join(wsDir, 'reports'));
      expect(stamps).toHaveLength(1);

      await runManagerAgent(deps, {
        issueId,
        containerName: 'c',
        hostDir: wsDir,
        issueTitle: 'Report интеграция', description: '', repoPaths: [],
        trigger: 'manual',
      });
      expect(releases).toHaveLength(1);
      expect(readdirSync(join(wsDir, 'reports'))).toEqual(stamps);
      expect(isManagerRunActive(issueId)).toBe(true);

      releases[0]();
      await first;
      expect(isManagerRunActive(issueId)).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('F28: архивировать нечего → dir=null, корень не трогается', () => {
    const root = tempRoot();
    expect(archiveReportArtifacts(root, 'no-such-issue')).toEqual({
      dir: null,
      files: [],
    });
  });

  it('архив уносит report.json предыдущего прогона, а не оставляет его следующему', () => {
    const root = tempRoot();
    const issueDir = join(root, 'issue-x');
    mkdirSync(issueDir, { recursive: true });
    writeFileSync(join(issueDir, 'report.md'), '# Отчёт' + String.fromCharCode(10));
    writeFileSync(join(issueDir, 'report.html'), '<html></html>');
    writeFileSync(join(issueDir, 'report.json'), '{"verdict":"старый"}');

    const archived = archiveReportArtifacts(root, 'issue-x');

    expect(archived.files.sort()).toEqual(['report.html', 'report.json', 'report.md']);
    expect(existsSync(join(issueDir, 'report.json'))).toBe(false);
    expect(readFileSync(join(archived.dir ?? '', 'report.json'), 'utf8')).toContain('старый');
  });

  it('прошлая сессия отчёта уносится в архив — прогон не наследует старый контракт', () => {
    const root = tempRoot();
    const issueId = 'abc12345-0000-0000-0000-000000000000';
    const previous = process.env.PI_SESSION_DIR;
    process.env.PI_SESSION_DIR = root;
    try {
      const dir = join(root, `issue-${issueId}`);
      mkdirSync(dir, { recursive: true });
      const base = `2026-01-01T00-00-00-000Z_issue.${issueId}.manager.jsonl`;
      const variant = `2026-01-01T00-10-00-000Z_issue.${issueId}.manager.try-u1.jsonl`;
      const other = '2026-01-01T00-00-00-000Z_run.zzz.jsonl';
      for (const name of [base, variant, other]) {
        writeFileSync(join(dir, name), '{"type":"session"}');
      }

      const moved = archiveReportSession(
        issueId,
        `issue.${issueId}.manager`,
        join(root, 'archive'),
      );

      expect(moved.sort()).toEqual([base, variant].sort());
      expect(existsSync(join(dir, base))).toBe(false);
      expect(existsSync(join(dir, variant))).toBe(false);
      expect(existsSync(join(dir, other))).toBe(true);
      expect(existsSync(join(root, 'archive', base))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.PI_SESSION_DIR;
      else process.env.PI_SESSION_DIR = previous;
    }
  });

  it('settle пишет proper StepReport: verdict, русский Итог из report.md, changeClass, key findings', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    seedResolveReport(
      db,
      issueId,
      iteration,
      'Panel is ready. Tests are green. Extra removed.',
    );

    const { status, report } = await settleManager(root, db, issueId, iteration, {
      'report.md': '# Отчёт\n\n## Итог\n\nПанель готова. Тесты зелёные.\n',
    });

    expect(status).toBe('success');
    expect(report).not.toBeNull();
    expect(report!.status).toBe('pass');
    expect(report!.summary).toBe('Панель готова. Тесты зелёные.');
    expect(report!.summary).not.toContain('Panel');
    expect(report!.changeClass).toBe('code');
    expect(report!.findings).toHaveLength(1);
    expect(report!.findings![0].severity).toBe('major');
    expect(report!.findings![0].description).toContain('Кнопка не кликалась');
  });

  it('settle без секции Итог — summary движка', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    seedResolveReport(db, issueId, iteration, 'Panel is ready. Tests are green.');

    const { status, report } = await settleManager(root, db, issueId, iteration, {
      'report.md': '# Отчёт\n\nТекст без итоговой секции.\n',
    });

    expect(status).toBe('success');
    expect(report).not.toBeNull();
    expect(report!.summary).toBe('Panel is ready. Tests are green.');
  });

  it('settle обрезает длинный Итог до briefSummary', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    seedResolveReport(db, issueId, iteration, 'Panel is ready.');
    const longItog = `${'Длинное предложение проделанной работы '.repeat(9)}итог. Второе предложение тоже длинное и про работу.`;

    const { status, report } = await settleManager(root, db, issueId, iteration, {
      'report.md': `# Отчёт\n\n## Итог\n\n${longItog}\n`,
    });

    expect(status).toBe('success');
    expect(report).not.toBeNull();
    expect(report!.summary.length).toBeLessThanOrEqual(301);
    expect(report!.summary.endsWith('…')).toBe(true);
    expect(report!.summary.startsWith('Длинное предложение')).toBe(true);
    expect(report!.summary).not.toContain('Panel');
  });
});
