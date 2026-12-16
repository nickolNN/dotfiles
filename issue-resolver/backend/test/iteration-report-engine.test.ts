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
import type {
  Iteration,
  PipelineStep,
  StepExecutionResult,
  StepRunWithLog,
} from '@issue-resolver/shared';
import { StepReportStatus, StepRunStatus, TaskStatus, parseStepReport } from '@issue-resolver/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issues, iterations, stepRuns, stepOutputs } from '../src/db/schema';
import { FakeContainerController } from '../src/docker/controller';
import { FakeGitService } from '../src/git/service';
import { FakePiRunner, type PiRunOptions } from '../src/pi/runner';
import { InMemoryStepSessionRegistry } from '../src/pi/session-registry';
import { FakeMrClient } from '../src/pr/mr';
import { InMemorySseHub } from '../src/sse/hub';
import {
  buildEngineReport,
  runIssueIteration,
  type IterationRunDeps,
} from '../src/workflow/run-iteration.service';

const NOW = '2026-06-01T00:00:00.000Z';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-engine-report-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runRow(
  step: PipelineStep,
  report: unknown,
  status: StepRunStatus = StepRunStatus.success,
): StepRunWithLog {
  return {
    id: randomUUID(),
    issue_id: 'issue-x',
    iteration_id: 'iter-x',
    step,
    attempt: 1,
    status,
    context: '',
    feedback: null,
    created_at: NOW,
    updated_at: NOW,
    stdout: '',
    stderr: '',
    events: [],
    stats: null,
    report: report === null ? null : JSON.stringify(report),
    screenshots_dir: null,
  };
}

const pass = (step: PipelineStep): StepExecutionResult => ({
  step,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: `${step} ok` },
  stdout: '',
  stderr: '',
});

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
      title: 'Engine отчёт',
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

describe('buildEngineReport — краткий RU-отчёт из step_outputs', () => {
  const base = {
    title: 'Починить борд',
    number: 2,
    status: 'completed',
    generatedAt: NOW,
    mergeRequests: [
      {
        repository_url: 'https://git.example.com/a/b.git',
        url: 'https://git.example.com/a/b/-/merge_requests/7',
        title: 'Fix board',
      },
    ],
    screenshots: ['01-board.png', '02-after.png'],
  };

  it('verdict-first, итог из resolve, MR-ссылки, gallery, changeClass, key findings', () => {
    const runs = [
      runRow('resolve', {
        status: 'pass',
        summary: 'Борд свёрстан. Тесты зелёные. Лишнее убрано.',
        changeClass: 'code',
        findings: [
          { severity: 'major', description: 'Кнопка не кликалась' },
          { severity: 'minor', description: 'Мелкий отступ' },
        ],
      }),
      runRow('pr', { status: 'pass', summary: 'MR открыт.' }),
    ];
    const { md, doc } = buildEngineReport({ ...base, runs });

    expect(md.startsWith('# Починить борд')).toBe(true);
    const verdictAt = md.indexOf('✅ Выполнено');
    const summaryAt = md.indexOf('## Итог');
    expect(verdictAt).toBeGreaterThan(-1);
    expect(verdictAt).toBeLessThan(summaryAt);
    expect(md).toContain('Борд свёрстан. Тесты зелёные.');
    expect(md).not.toContain('Лишнее убрано.');
    expect(md).toContain('Класс изменения: code.');
    expect(md).toContain(
      '- [Fix board](https://git.example.com/a/b/-/merge_requests/7)',
    );
    expect(md).toContain('![01-board.png](screenshots/01-board.png)');
    expect(md).toContain('![02-after.png](screenshots/02-after.png)');
    expect(md).toContain('**major**: Кнопка не кликалась');
    expect(md).not.toContain('Мелкий отступ');

    expect(md).not.toContain('```');
    expect(md).not.toMatch(/метрик|metrology|diff --git|git log/i);

    expect(doc.verdict).toBe('pass');
    expect(doc.status).toBe('completed');
    expect(doc.changeClass).toBe('code');
    expect(doc.steps.map((s) => s.step)).toEqual(['resolve', 'pr']);
    expect(doc.merge_requests).toHaveLength(1);
    expect(doc.findings).toHaveLength(2);
    expect(doc.screenshots).toEqual(['01-board.png', '02-after.png']);
    expect(doc.summary).toContain('Лишнее убрано.');
  });

  it('trivial/none pass → несколько строк, без gallery/MR/findings', () => {
    const runs = [
      runRow('resolve', {
        status: 'pass',
        summary: '',
        changeClass: 'none',
      }),
    ];
    const { md, doc } = buildEngineReport({
      ...base,
      runs,
      mergeRequests: [],
      screenshots: [],
    });
    expect(md).toContain('✅ Выполнено');
    expect(md).toContain('Изменений не потребовалось.');
    expect(md).toContain('Класс изменения: none.');
    expect(md).not.toContain('## Ссылки');
    expect(md).not.toContain('## Скриншоты');
    expect(md).not.toContain('## Замечания');
    expect(md.trim().split('\n').length).toBeLessThanOrEqual(9);
    expect(doc.verdict).toBe('pass');
    expect(doc.changeClass).toBe('none');
  });

  it('failed → вердикт fail, итог из pr при пустом resolve', () => {
    const runs = [
      runRow('resolve', { status: 'fail', summary: '' }, StepRunStatus.failed),
      runRow('pr', { status: 'pass', summary: 'Ветка запушена.' }),
    ];
    const { md, doc } = buildEngineReport({
      ...base,
      status: 'failed',
      runs,
      mergeRequests: [],
      screenshots: [],
    });
    expect(md).toContain('❌ Не выполнено');
    expect(md).toContain('Ветка запушена.');
    expect(doc.verdict).toBe('fail');
  });
});

describe('терминальный хук Q9 — engine собирает json, менеджер пишет md', () => {
  class ManagerStubPi extends FakePiRunner {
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

  async function runOnce(
    db: Db,
    deps: IterationRunDeps,
    issueId: string,
    iteration: Iteration,
  ): Promise<void> {
    await runIssueIteration(db, deps, {
      issue: { id: issueId, title: 'Engine отчёт', pipelineSteps: ['resolve'] },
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

  it('completed: engine пишет json/html, менеджер — md, success-строка manager c proper StepReport', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    const shotsDir = join(root, issueId, 'screenshots');
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, '01-board.png'), 'png');
    writeFileSync(join(shotsDir, '99-unreferenced.png'), 'png');
    const pi = new ManagerStubPi(root, {
      'report.md': '# Отчёт\n\n## Итог\nБорд готов.\n',
    });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: {
        status: StepReportStatus.pass,
        summary: 'Борд готов. Доказательство: screenshots/01-board.png',
      },
      stdout: '',
      stderr: '',
    });

    await runOnce(db, deps, issueId, iteration);

    const managerCall = pi.calls.find((call) =>
      call.options?.stepRunId?.endsWith('.manager'),
    );
    expect(managerCall).toBeDefined();
    expect(managerCall!.options?.tools).toEqual(['write']);
    expect(managerCall!.prompt).toContain('Борд готов.');

    const wsDir = join(root, issueId);
    const md = readFileSync(join(wsDir, 'report.md'), 'utf8');
    expect(md).toContain('## Итог');
    expect(md).not.toContain('99-unreferenced.png');
    expect(existsSync(join(wsDir, 'report.html'))).toBe(true);

    const doc = JSON.parse(readFileSync(join(wsDir, 'report.json'), 'utf8'));
    expect(doc.verdict).toBe('pass');
    expect(doc.screenshots).toEqual(['01-board.png']);
    expect(doc.screenshots).not.toContain('99-unreferenced.png');
    expect(Array.isArray(doc.steps)).toBe(true);

    const managerRun = db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.issue_id, issueId))
      .all()
      .find((row) => row.step === 'manager');
    expect(managerRun).toMatchObject({
      status: StepRunStatus.success,
      context: 'post-iteration',
      iteration_id: null,
    });
    const output = db
      .select()
      .from(stepOutputs)
      .all()
      .find((row) => row.step_run_id === managerRun?.id);
    const report = parseStepReport(output?.report ?? '');
    expect(report).not.toBeNull();
    expect(report!.status).toBe('pass');
    expect(report!.summary).toContain('Борд готов.');

    expect(
      existsSync(
        join(wsDir, '.iteration-results', iteration.id, 'report.md'),
      ),
    ).toBe(true);
  });

  it('цитируемые .webp/.jpg попадают в gallery, нецитируемый — нет', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    const shotsDir = join(root, issueId, 'screenshots');
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, '01-board.png'), 'png');
    writeFileSync(join(shotsDir, '02-flow.webp'), 'webp');
    writeFileSync(join(shotsDir, '03-after.jpg'), 'jpg');
    writeFileSync(join(shotsDir, '99-unreferenced.png'), 'png');
    const pi = new ManagerStubPi(root, { 'report.md': '# Отчёт\n' });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue({
      step: 'resolve',
      exitCode: 0,
      report: {
        status: StepReportStatus.pass,
        summary:
          'Борд готов. Доказательства: screenshots/01-board.png, screenshots/02-flow.webp, screenshots/03-after.jpg',
      },
      stdout: '',
      stderr: '',
    });

    await runOnce(db, deps, issueId, iteration);

    const wsDir = join(root, issueId);
    const doc = JSON.parse(readFileSync(join(wsDir, 'report.json'), 'utf8'));
    expect(doc.screenshots).toEqual([
      '01-board.png',
      '02-flow.webp',
      '03-after.jpg',
    ]);
    const html = readFileSync(join(wsDir, 'report.html'), 'utf8');
    expect(html).toContain('data:image');
  });

  it('прошлый report.md/html архивируется перед новым прогоном', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const { issueId, iteration } = seedIteration(db, ['resolve']);
    const wsDir = join(root, issueId);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'report.md'), '# СТАРЫЙ\n');
    writeFileSync(join(wsDir, 'report.html'), '<html>старый</html>');
    const pi = new ManagerStubPi(root, {
      'report.md': '# Новый\n\n## Итог\nГотово.\n',
    });
    const deps = makeDeps(pi);
    deps.workspaceRoot = root;
    pi.enqueue(pass('resolve'));

    await runOnce(db, deps, issueId, iteration);

    expect(readFileSync(join(wsDir, 'report.md'), 'utf8')).toContain('## Итог');
    const stamps = readdirSync(join(wsDir, 'reports'));
    expect(stamps).toHaveLength(1);
    expect(
      readFileSync(join(wsDir, 'reports', stamps[0], 'report.md'), 'utf8'),
    ).toBe('# СТАРЫЙ\n');
  });
});
