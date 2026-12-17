import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStatus } from '@issue-resolver/shared';
import type { PipelineStep } from '@issue-resolver/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { createDb } from '../src/db/client';
import { issues, iterations, stepOutputs, stepRuns } from '../src/db/schema';
import { buildManagerPrompt } from '../src/workflow/manager-prompt';

const NOW = '2026-06-01T00:00:00.000Z';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ir-manager-prompt-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function seedIssue(db: Db): string {
  const issueId = randomUUID();
  db.insert(issues)
    .values({
      id: issueId,
      title: 'Задача',
      jira_issue_url: null,
      pipeline_steps: ['resolve'],
      container_name: null,
      status: 'completed',
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return issueId;
}

function seedIteration(
  db: Db,
  issueId: string,
  number: number,
  status: TaskStatus = TaskStatus.completed,
): string {
  const iterationId = randomUUID();
  db.insert(iterations)
    .values({
      id: iterationId,
      issue_id: issueId,
      number,
      context: 'ctx',
      review_context: '',
      is_review_need: false,
      steps: ['resolve'],
      status,
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
  return iterationId;
}

function seedRun(
  db: Db,
  issueId: string,
  iterationId: string,
  step: PipelineStep,
  report: unknown,
): void {
  const runId = randomUUID();
  db.insert(stepRuns)
    .values({
      id: runId,
      issue_id: issueId,
      iteration_id: iterationId,
      step,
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
      step_run_id: runId,
      report: JSON.stringify(report),
      created_at: NOW,
      updated_at: NOW,
    })
    .run();
}

function inputFor(issueId: string) {
  return {
    issueId,
    issueTitle: 'Задача',
    description: 'Описание задачи',
    repoPaths: ['/app'],
  };
}

describe('buildManagerPrompt — всё inline, один проход', () => {
  it('инлайнит summary, findings и decisions шагов', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1);
    seedRun(db, issueId, iterationId, 'resolve', {
      status: 'pass',
      summary: 'Панель свёрстана. Тесты зелёные.',
      changeClass: 'code',
      findings: [{ severity: 'major', description: 'Кнопка не кликалась' }],
      decisions: ['Выбран grid'],
    });

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('You are the task manager');
    expect(prompt).toContain('### resolve — success');
    expect(prompt).toContain('Панель свёрстана. Тесты зелёные.');
    expect(prompt).toContain('[major] Кнопка не кликалась');
    expect(prompt).toContain('Выбран grid');
    expect(prompt).toContain('Change class: code.');
    expect(prompt).toContain('Задача');
    expect(prompt).toContain('Описание задачи');
    expect(prompt).toContain('✅ Выполнено');
  });

  it('инлайнит narrative и TASK-NOTES.md, а не отправляет читать файлы', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1);
    seedRun(db, issueId, iterationId, 'resolve', {
      status: 'pass',
      summary: 'Готово.',
    });
    const narrativesDir = join(root, issueId, 'iterations', '1');
    mkdirSync(narrativesDir, { recursive: true });
    writeFileSync(
      join(narrativesDir, '.resolve.md'),
      'Решение: панель через grid, потому что flex ломал перенос.\n',
      'utf8',
    );
    writeFileSync(
      join(root, issueId, 'TASK-NOTES.md'),
      'Нюанс: dev-сервер падает без NODE_ENV=development.\n',
      'utf8',
    );

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('iterations/1/.resolve.md');
    expect(prompt).toContain('панель через grid, потому что flex ломал перенос');
    expect(prompt).toContain('## TASK-NOTES.md');
    expect(prompt).toContain('dev-сервер падает без NODE_ENV=development');
    expect(prompt).toContain('do NOT explore files');
  });

  it('несколько итераций → inline последней терминальной, не всех подряд', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const first = seedIteration(db, issueId, 1);
    const second = seedIteration(db, issueId, 2);
    seedIteration(db, issueId, 3, TaskStatus.pending);
    seedRun(db, issueId, first, 'resolve', { status: 'pass', summary: 'Первая попытка.' });
    seedRun(db, issueId, second, 'resolve', { status: 'pass', summary: 'Вторая попытка.' });
    for (const n of [1, 2]) {
      const dir = join(root, issueId, 'iterations', String(n));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '.resolve.md'), `narrative-${n}\n`, 'utf8');
    }

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('Вторая попытка.');
    expect(prompt).toContain('narrative-2');
    expect(prompt).not.toContain('Первая попытка.');
    expect(prompt).not.toContain('narrative-1');
    expect(prompt).toContain('iteration #2');
  });

  it('пишет report.json и инлайнит MR-ссылки', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1);
    seedRun(db, issueId, iterationId, 'resolve', {
      status: 'pass',
      summary: 'Готово.',
      changeClass: 'code',
    });
    mkdirSync(join(root, issueId), { recursive: true });
    writeFileSync(
      join(root, issueId, 'result.json'),
      JSON.stringify({
        merge_requests: [
          {
            repository_url: 'https://git.example.com/a/b.git',
            url: 'https://git.example.com/a/b/-/merge_requests/7',
            title: 'Fix board',
          },
        ],
      }),
      'utf8',
    );

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('[Fix board](https://git.example.com/a/b/-/merge_requests/7)');
    expect(prompt).not.toContain('malformed');
    const jsonPath = join(root, issueId, 'report.json');
    expect(existsSync(jsonPath)).toBe(true);
    const doc = JSON.parse(readFileSync(jsonPath, 'utf8'));
    expect(doc.verdict).toBe('pass');
    expect(doc.changeClass).toBe('code');
    expect(doc.merge_requests).toHaveLength(1);
    expect(doc.steps.map((step: { step: string }) => step.step)).toEqual(['resolve']);
  });

  it('нет итераций → fallback-вердикт, писать report.md всё равно велено', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const issueId = seedIssue(db);

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('(no step reports)');
    expect(prompt).toContain('❌ Не выполнено');
    expect(prompt).toContain('WRITE it to `report.md`');
    const doc = JSON.parse(
      readFileSync(join(root, issueId, 'report.json'), 'utf8'),
    );
    expect(doc.verdict).toBe('fail');
  });

  it('failed-итерация → вердикт fail в промпте и в report.json', async () => {
    const root = tempRoot();
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    const iterationId = seedIteration(db, issueId, 1, TaskStatus.failed);
    seedRun(db, issueId, iterationId, 'resolve', { status: 'fail', summary: 'Не вышло.' });

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('❌ Не выполнено');
    expect(prompt).toContain('Не вышло.');
    const doc = JSON.parse(
      readFileSync(join(root, issueId, 'report.json'), 'utf8'),
    );
    expect(doc.verdict).toBe('fail');
  });
});

describe('buildManagerPrompt — merge_requests: absent / malformed', () => {
  const MALFORMED_NOTE =
    '(result.json: merge_requests is malformed — unusable entries were skipped)';

  function seedTask(root: string) {
    const db = createDb(':memory:');
    const issueId = seedIssue(db);
    seedIteration(db, issueId, 1);
    mkdirSync(join(root, issueId), { recursive: true });
    return { db, issueId };
  }

  function writeResult(root: string, issueId: string, text: string): void {
    writeFileSync(join(root, issueId, 'result.json'), text, 'utf8');
  }

  it('absent: нет result.json → секция MR молчит, маркера нет', async () => {
    const root = tempRoot();
    const { db, issueId } = seedTask(root);

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).not.toContain('## Merge requests');
    expect(prompt).not.toContain('malformed');
  });

  it('absent: пустой список / нет ключа → так же молчит', async () => {
    const root = tempRoot();
    const { db, issueId } = seedTask(root);
    writeResult(root, issueId, '{"merge_requests":[]}');

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).not.toContain('## Merge requests');
    expect(prompt).not.toContain('malformed');
  });

  it('malformed: битый JSON → маркер в промпте, ссылок нет', async () => {
    const root = tempRoot();
    const { db, issueId } = seedTask(root);
    writeResult(root, issueId, '{broken');

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain('## Merge requests');
    expect(prompt).toContain(MALFORMED_NOTE);
    const doc = JSON.parse(
      readFileSync(join(root, issueId, 'report.json'), 'utf8'),
    );
    expect(doc.merge_requests).toHaveLength(0);
  });

  it('malformed: не-массив merge_requests → маркер в промпте', async () => {
    const root = tempRoot();
    const { db, issueId } = seedTask(root);
    writeResult(root, issueId, '{"merge_requests":"nope"}');

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain(MALFORMED_NOTE);
  });

  it('malformed: запись без url → маркер + валидная ссылка сохранена в промпте и report.json', async () => {
    const root = tempRoot();
    const { db, issueId } = seedTask(root);
    writeResult(
      root,
      issueId,
      JSON.stringify({
        merge_requests: [
          { title: 'без url' },
          { url: 'https://git.example.com/mr/1' },
          'строка',
        ],
      }),
    );

    const prompt = await buildManagerPrompt(db, { workspaceRoot: root }, inputFor(issueId));

    expect(prompt).toContain(MALFORMED_NOTE);
    expect(prompt).toContain(
      '[https://git.example.com/mr/1](https://git.example.com/mr/1)',
    );
    const doc = JSON.parse(
      readFileSync(join(root, issueId, 'report.json'), 'utf8'),
    );
    expect(doc.merge_requests).toHaveLength(1);
    expect(doc.merge_requests[0].url).toBe('https://git.example.com/mr/1');
  });
});