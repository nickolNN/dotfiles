import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedStage, PipelineStep, StepReportScenario } from '@issue-resolver/shared';
import { DEFAULT_MAX_EXECUTORS, MAX_PIPELINE_ATTEMPTS, REFINED_PLAN_CHAR_LIMIT } from '@issue-resolver/shared';
import { describe, expect, it } from 'vitest';
import { STEP_SYSTEM_APPEND, buildStageCoordinatorPrompt, buildStageSoloPrompt, buildStageWorkerPrompt, buildStagedFinalCoordinatorPrompt, buildStepPrompt, previousAttemptFeedback, type PrTarget, type StagePromptInput } from '../src/workflow/prompts';

const base = {
  issueTitle: 'Поправить вход в личный кабинет',
  description: 'Описание задачи',
  jiraText: 'Текст из Jira' as string | null,
  context: 'Пользователь не может войти после сброса пароля.',
  feedback: null as string | null,
  refinedPlan: null as string | null,
  repoPaths: ['/workspaces/issue-1/app', '/workspaces/issue-1/lib'],
  desiredResult: undefined as 'md' | 'html' | undefined,
  attachmentPaths: undefined as string[] | undefined,
  workingDir: undefined as string | undefined,
  previousOutcome: null as string | null,
  reviewContext: null as string | null,
  pipelineSteps: undefined as PipelineStep[] | undefined,
  devServerPort: null as number | null | undefined,
  credentials: null as string | null | undefined,
  prTargets: undefined as PrTarget[] | undefined,
  workerCount: undefined as number | undefined,
  iterationCount: undefined as number | undefined,
  attempt: undefined as number | undefined,
  resolveScenarios: undefined as StepReportScenario[] | undefined,
};

function flat(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function prompt(
  step: PipelineStep,
  overrides: Partial<typeof base> = {},
): string {
  return buildStepPrompt({ ...base, step, ...overrides });
}

describe('buildStepPrompt', () => {
  it('resolve: title + HARD-RULES + commit/push ban', () => {
    const text = prompt('resolve');

    expect(text).toContain('Поправить вход в личный кабинет');
    expect(text).toContain('HARD-RULES');
    expect(text.toLowerCase()).toContain('commit');
    expect(text.toLowerCase()).toContain('push');
    expect(text).toContain('/workspaces/issue-1/app');
    expect(text).toContain('the tests covering');
    expect(text).not.toContain(
      'running build, test, commit, or push is forbidden',
    );
  });

  it('refine: потолок параллелизма = worker_count, а не константа движка', () => {
    expect(prompt('refine')).toContain(
      `Parallel executors: at most ${DEFAULT_MAX_EXECUTORS} at the same moment`,
    );
    expect(prompt('refine', { workerCount: 3 })).toContain(
      'Parallel executors: at most 3 at the same moment',
    );
    expect(prompt('refine', { workerCount: 9 })).toContain(
      'Parallel executors: at most 9 at the same moment',
    );
    expect(prompt('refine', { workerCount: 0 })).toContain(
      `Parallel executors: at most ${DEFAULT_MAX_EXECUTORS} at the same moment`,
    );
    expect(prompt('refine')).not.toContain('Maximum parallel agents');
  });

  it('refine: бриф воркера — отдельный файл, лимит символов не рендерится', () => {
    const text = prompt('refine');

    expect(text).not.toContain('{{PLAN_CHAR_LIMIT}}');
    expect(text).not.toContain(
      REFINED_PLAN_CHAR_LIMIT.toLocaleString('en-US').replace(/,/g, ' '),
    );
    expect(text).not.toContain(String(REFINED_PLAN_CHAR_LIMIT));
    expect(text).toContain('iterations/<n>/brief-s<i>-w<n>.md');
    expect(text).toContain(
      "The engine inlines that file into the executor's prompt",
    );
    expect(flat(text)).toContain(
      'a solo executor or lead without a brief file gets the head of `plan.md`',
    );
  });

  it('refine: при worker_count=1 объём всё равно делится — промпт ведёт в stages', () => {
    const text = prompt('refine', { workerCount: 1 });

    expect(text).toContain('Parallel executors: 1');
    expect(text).toContain('A single stage with one executor is `single`');
    expect(text).toContain('one executor per stage');
  });

  it('refine: working set — вторая ось оценки размера', () => {
    const text = prompt('refine');

    expect(text).toContain('Does the change fit one executor');
    expect(text).toContain('working set');
    expect(text).toContain('dozen files');
  });

  it('refine/resolve: репозитории помечены create MR из задачи, а не спрашиваются', () => {
    const targets: PrTarget[] = [
      { path: '/workspaces/issue-1/app', repoUrl: 'https://git.example.com/scm/project/app.git', baseBranch: 'dev', createMr: true },
      { path: '/workspaces/issue-1/lib', repoUrl: 'https://git.example.com/scm/project/lib.git', baseBranch: 'dev', createMr: false },
    ];

    for (const step of ['refine', 'resolve', 'test'] as PipelineStep[]) {
      const text = prompt(step, { prTargets: targets });
      expect(text).toContain('- /workspaces/issue-1/app — create MR: yes');
      expect(text).toContain('- /workspaces/issue-1/lib — create MR: no');
    }

    expect(prompt('refine')).toContain('- /workspaces/issue-1/app');
    expect(prompt('refine')).not.toContain('— create MR:');
  });

  it('refine/resolve: репозиторий без цели публикации остаётся без разметки MR', () => {
    const text = prompt('resolve', {
      prTargets: [
        { path: '/workspaces/issue-1/app', repoUrl: 'https://git.example.com/scm/project/app.git', baseBranch: 'dev', createMr: true },
      ],
    });

    expect(text).toContain('- /workspaces/issue-1/app — create MR: yes');
    expect(text).toContain('- /workspaces/issue-1/lib');
    expect(text).not.toContain('/workspaces/issue-1/lib — create MR:');
  });

  it('refine: цель публикации для пути вне рабочей копии молча игнорируется', () => {
    const text = prompt('refine', {
      prTargets: [
        { path: '/workspaces/other/repo', repoUrl: 'https://git.example.com/scm/project/repo.git', baseBranch: 'dev', createMr: true },
      ],
    });

    expect(text).not.toContain('— create MR:');
    expect(text).not.toContain('/workspaces/other/repo');
  });

  it('refine: без репозиториев цели публикации не появляются', () => {
    const text = prompt('refine', {
      repoPaths: [],
      prTargets: [
        { path: '/workspaces/issue-1/app', repoUrl: 'https://git.example.com/scm/project/app.git', baseBranch: 'dev', createMr: true },
      ],
    });

    expect(text).toContain('There are no repositories');
    expect(text).not.toContain('— create MR:');
  });

  it('codemode живёт в capabilities, системный append его не дублирует', () => {
    expect(STEP_SYSTEM_APPEND).not.toContain('codemode');
    expect(prompt('resolve')).toContain(
      '`codemode` — prefer it over a pile of single calls',
    );
  });

  it('teaches batching as a shape, not only as a preference', () => {
    const steps: PipelineStep[] = ['refine', 'resolve', 'review', 'test', 'pr'];

    for (const step of steps) {
      const text = prompt(step, { workingDir: '/workspaces/issue-1' }).replace(
        /\s+/g,
        ' ',
      );
      expect(text).toContain('Promise.allSettled');
      expect(text).toContain('run independent calls at the same time');
      expect(text).toContain('A script wrapping a **single** call');
      expect(text).toContain('Independent calls belong in one turn');
    }
  });

  it('tells every step to write its deliverable once, at the end', () => {
    const steps: PipelineStep[] = ['refine', 'resolve', 'review', 'test', 'pr'];

    for (const step of steps) {
      const text = prompt(step, { workingDir: '/workspaces/issue-1' }).replace(
        /\s+/g,
        ' ',
      );
      expect(text).toContain('Write each deliverable once, at the end');
      expect(text).toContain('not a work log');
      expect(text).toContain('Do not maintain it while you work');
    }
  });

  it('gives the pr step the exact repository_url the backend matches on', () => {
    const url = 'https://git.example.com/scm/project/app.git';
    const text = prompt('pr', {
      prTargets: [
        {
          path: '/workspaces/issue-1/app',
          repoUrl: url,
          baseBranch: 'dev',
          createMr: true,
        },
      ],
    });

    expect(text).toContain('use the exact URL from the Targets block');
    expect(text).toContain('repository_url `' + url + '`');
  });

  it('makes the tester inventory existing verification assets before authoring', () => {
    const text = prompt('test', { workingDir: '/workspaces/issue-1' }).replace(
      /\s+/g,
      ' ',
    );

    expect(text).toContain('Inventory before you author');
    expect(text).toContain('e2e/helpers/');
    expect(text).toContain('Run the covering spec FIRST');
    expect(text).toContain('Reuse or extend what you find');
    expect(text).toContain('name that gap');
  });

  it('gives the tester a stopping condition', () => {
    const text = prompt('test', { workingDir: '/workspaces/issue-1' }).replace(
      /\s+/g,
      ' ',
    );

    expect(text).toContain('When you are done');
    expect(text).toContain(
      'You are done when every acceptance criterion of the plan and every reported scenario has an observed result',
    );
    expect(text).toContain('recorded ONCE');
    expect(text).toContain('Debugging your own harness is not verification');
    expect(text).toContain('ONE fix attempt');
    expect(text).toContain('Never end the step with a probe still being edited');
  });

  it('каждый шаг конвейера требует отчёт шага по контрактному пути', () => {
    const steps: PipelineStep[] = ['refine', 'resolve', 'review', 'test', 'pr'];

    for (const step of steps) {
      const text = prompt(step, { workingDir: '/workspaces/issue-1' });
      expect(text).toContain('/workspaces/issue-1/.issue-step-result.json');
      expect(text).toContain('Output contract');
      expect(text).toContain('`codemode` — prefer it over a pile of single calls');
    }
  });

  it('test: тестовый аккаунт попадает в промпт, без аккаунта — запрет мока', () => {
    const withAccount = prompt('test', {
      credentials: 'https://dev.example.com · login · secret',
    });
    expect(withAccount).toContain('https://dev.example.com · login · secret');
    expect(withAccount).toContain('Test account for this repository');
    expect(withAccount).toContain(
      'Never copy the password or token into `.issue-step-result.json`',
    );

    const withoutAccount = prompt('test');
    expect(withoutAccount).toContain('No test account is configured');
    expect(withoutAccount).toContain('A mock or stub backend is');
  });

  it('resolve: тестовый аккаунт доходит до исполнителя, иначе — явное «аккаунта нет»', () => {
    const withAccount = prompt('resolve', {
      credentials: 'https://dev.example.com · robot · secret',
    });
    expect(withAccount).toContain('Test account for this repository');
    expect(withAccount).toContain('https://dev.example.com · robot · secret');
    expect(withAccount).toContain(
      'Never copy the password or token into `.issue-step-result.json`',
    );

    expect(prompt('resolve')).toContain('No test account is configured');
  });

  it('test: браузер водит agent-browser с таймаутом 10 с, свой скрипт — для названного пробела', () => {
    const text = prompt('test');

    expect(text).toContain('Drive the real app with `agent-browser`');
    expect(text).toContain('Drive the page with these semantic commands');
    expect(text).toContain('Your own script is legal for a gap you NAME');
    expect(text).toContain('a loop of raw-JS actions, one per turn');
    expect(text).toContain('NO prior snapshot');
    expect(text).toContain('AGENT_BROWSER_DEFAULT_TIMEOUT=10000');
    expect(text).toContain('not found after 10 s');
    expect(text).toContain('agent-browser batch');
    expect(text).toContain('ONE `bash` call');
  });

  it('browser driving: фрагмент получают роли с браузером, остальные — нет', () => {
    for (const step of ['test', 'resolve'] as PipelineStep[]) {
      expect(prompt(step)).toContain('Driving a page');
    }
    for (const step of ['refine', 'review', 'pr', 'report'] as PipelineStep[]) {
      expect(prompt(step)).not.toContain('Driving a page');
    }
  });

  it('browser driving: граница локальное/интернет — ссылка на глобальные правила, без пересказа пейсинга', () => {
    const text = flat(prompt('test'));

    expect(text).toContain('Internet & browser tools');
    expect(text).toContain('host.docker.internal');
    expect(text).not.toContain('randomized 2–8s');
    expect(text).not.toContain('one internet call per message');
  });

  it('test: бюджет починки harness — 1 попытка обычной пробе, 3 единственному проверяющему критерию', () => {
    const text = flat(prompt('test'));

    expect(text).toContain('ONE fix attempt');
    expect(text).toContain(
      'A harness that is the only way to verify a named acceptance criterion gets THREE attempts',
    );
  });

  it('pr: разметка create MR сосуществует с блоком целей (base-ветка не потеряна)', () => {
    const text = prompt('pr', {
      prTargets: [
        {
          path: '/workspaces/issue-1/app',
          repoUrl: 'https://git.example.com/scm/project/app.git',
          baseBranch: 'release-7',
          createMr: true,
        },
      ],
    });

    expect(text).toContain('- /workspaces/issue-1/app — create MR: yes');
    expect(text).toContain(
      '- /workspaces/issue-1/app — repository_url `https://git.example.com/scm/project/app.git`, base `release-7`, create MR: yes',
    );
  });

  it('resolve: with repos — зависимости уже поставлены подготовкой; without repos — файлы в рабочую папку', () => {
    const withRepos = prompt('resolve');
    expect(withRepos).toContain('Dependencies are already installed');

    const withoutRepos = prompt('resolve', { repoPaths: [] });
    expect(withoutRepos).toContain('There are no repositories');
    expect(withoutRepos).toContain('task working folder');
    expect(withoutRepos).not.toContain('Dependencies are already installed');
  });

  it('resolve: НЕ говорит генерировать report.html — это задача report-агента', () => {
    const text = prompt('resolve', { desiredResult: 'html' });

    expect(text).not.toContain('report.html');
    expect(text).not.toContain('self-contained');
    expect(text).not.toContain('data URIs');
    expect(text).toContain('.issue-step-result.json');
  });

  it('resolve: НЕ говорит генерировать report.md/report.html — это удел report-шага', () => {
    for (const desiredResult of ['md', undefined] as const) {
      const text = prompt('resolve', { desiredResult });

      expect(text).not.toContain('report.md');
      expect(text).not.toContain('report.html');
      expect(text).not.toContain('self-contained');
      expect(text).not.toContain('data URIs');
      expect(text).toContain('.issue-step-result.json');
      expect(text).toContain('.resolve.md');
    }
  });

  it('refine: главная задача — оценить размер и решить форму прогона', () => {
    const text = prompt('refine');

    expect(flat(text)).toContain('you size the work and decide its shape');
    expect(text).toContain('how big this task actually is');
    expect(text).toContain('## 3. Size the work');
    expect(text).toContain('a genuinely coherent small change → `single`');
    expect(text).toContain('This object is the point of the step');
  });

  it('refine: топология решается до плана', () => {
    const text = prompt('refine');
    const size = text.indexOf('## 3. Size the work');
    const brief = text.indexOf('## 4. Write the brief');

    expect(size).toBeGreaterThan(-1);
    expect(brief).toBeGreaterThan(size);
  });

  it('refine: развёрнутый бриф исполнителю, а не заметка на будущее', () => {
    const text = prompt('refine');

    expect(flat(text)).toContain("the executor's task description, not a memo");
    expect(text).toContain("the request in the user's words");
    expect(text).toContain('re-interview the user');
    expect(flat(text)).toContain("that worker's slice of the brief");
  });

  it('refine: asks via the `question` tool with options, not stdout/skills', () => {
    const text = prompt('refine');

    expect(text).toContain('`question` TOOL');
    expect(text).toContain('options');
    expect(text).toContain('BLOCKS until the user answers');
    expect(text).not.toContain('stdout');
    expect(text).not.toContain('grill-me');
    expect(text).not.toContain('to-questionnaire');
  });

  it('refine: планировщик решает «что», исполнитель — «как»', () => {
    const text = prompt('refine');

    expect(flat(text)).toContain('You decide WHAT has to change and WHY');
    expect(flat(text)).toContain('the execution step decides HOW');
    expect(text).toContain('## 1a. Division of labour');
  });

  it('refine: в plan.md запрещена правка — строки, текущий код, диффы', () => {
    const text = prompt('refine');

    expect(text).toContain('must NOT contain');
    expect(text).toContain('`file.ts:412`-style references');
    expect(text).toContain('current code quoted from the repository');
    expect(text).toContain('before → after code');
    expect(text).toContain('literal sequence of edits');
  });

  it('refine: чтение кода ограничено ориентированием, а не разбором правки', () => {
    const text = prompt('refine');

    expect(text).toContain('Orient, do not reverse-engineer the edit');
    expect(text).toContain('you opened a file to work out what the edit is');
    expect(text).toContain('Never enumerate `package.json`');
    expect(text).not.toContain('the file or module it lands in');
  });

  it('refine: у ориентирования есть бюджет, чтение файла целиком — не он', () => {
    const text = prompt('refine');

    expect(text).toContain('Orientation budget: about eight tool calls');
    expect(text).toContain('Reading a whole source file is not');
    expect(text).toContain('no line references and no quoted source');
  });

  it('refine: .refine.md — дельта итерации, а не копия брифа', () => {
    const text = prompt('refine');

    expect(flat(text)).toContain('write the delta, not a copy of the');
    expect(flat(text)).toContain('restating them here is a second copy that drifts');
    expect(flat(text)).toContain('neither home is a second copy of them');
  });

  it('refine: знание — в TASK-NOTES.md и документах репозитория, не в памяти', () => {
    const text = prompt('refine');

    expect(flat(text)).toContain('Knowledge has two homes');
    expect(flat(text)).toContain("the repository's own `AGENTS.md`");
    expect(flat(text)).toContain("only on the user's explicit word");
    expect(text).not.toContain('## Memory');
  });

  it('refine: планировщик не жмёт бриф в потолок — движок режет сам и зовёт в файл', () => {
    const text = prompt('refine');

    expect(flat(text)).not.toContain('capped at');
    expect(flat(text)).not.toContain('check the size');
    expect(flat(text)).toContain('length is never a rejection');
    expect(flat(text)).toContain('measuring or trimming it is not your job');
    expect(flat(text)).toContain('Keep the decisions and the split near the top');
  });

  it('refine: пути файлов допустимы только в карте владения для параллельных воркеров', () => {
    const text = prompt('refine');

    expect(text).toContain('exactly one purpose');
    expect(flat(text)).toContain('naming the files or area it owns');
  });

  it('refine: full context (description + Jira) + questions → plan', () => {
    const text = prompt('refine');

    expect(text).toContain('Issue description: Описание задачи');
    expect(text).toContain('Jira text: Текст из Jira');
    expect(text).toContain('questions');
    expect(text).toContain('plan');
  });

  it('resolve: repoPaths + issue description in the visible context', () => {
    const text = prompt('resolve');

    expect(text).toContain('/workspaces/issue-1/app');
    expect(text).toContain('Issue description: Описание задачи');
    expect(text).toContain('Jira text: Текст из Jira');
  });

  it('jiraText null → the "Jira text" line is not emitted', () => {
    const text = prompt('review', { jiraText: null });

    expect(text).not.toContain('Jira text');
  });

  it('review: чистое код-ревью — source-only, без запуска tests/build/browser', () => {
    const text = prompt('review');

    expect(text).toContain('independent code reviewer');
    expect(text).toContain('source code');
    expect(text).toContain('Read-only git only');
    expect(text).toContain('Read-only, enforced');
    expect(text).toContain('rejected before they start');
    expect(text).toContain('vitest');
    expect(text).toContain('iterations/<n>/.review.md');
    expect(text).toContain('.issue-step-result.json');
    expect(text).not.toContain('You are allowed to run');
    expect(text).not.toContain('Playwright');
    expect(text).not.toContain('Verify the real behavior');
  });

  it('review: severity решает возврат в разработку, придирка не поднимается до major', () => {
    const text = prompt('review');

    expect(text).toContain('Only `critical` and `major` send the change back');
    expect(text).toContain('Do not grade a nit up to `major`');
    expect(text).toContain('A defect in code this change did not touch is `minor`, never `major`');
    expect(text).toContain('not another cycle');
  });

  it('review: только чтение — проверяемое лишь запуском уходит в test', () => {
    const text = prompt('review');

    expect(text).toContain('What reading can prove');
    expect(text).toContain('Read-only, enforced');
    expect(text).toContain('is not yours to file');
    expect(text).toContain('If the repository keeps tests');
  });

  it('review: две оси — спека, затем стандарты репозитория', () => {
    const text = prompt('review');

    expect(text).toContain('Two passes, one verdict');
    expect(text).toContain('**Spec.**');
    expect(text).toContain('**Standards.**');
    expect(text).toContain('a beautiful implementation of the wrong behaviour is at least');
    expect(text).toContain('If the repository has no standards file');
  });

  it('review: источники стандартов названы, исключения не переоткрываются', () => {
    const text = prompt('review');

    expect(text).toContain('CODING_STANDARDS.md');
    expect(text).toContain('CONTRIBUTING.md');
    expect(text).toContain('REVIEW-EXCEPTIONS.md');
    expect(text).toContain('Do not file the recorded fact');
    expect(text).toContain('breaks the reason behind the exception');
  });

  it('review: смелл-лист есть, но машинно-проверяемое — не находка', () => {
    const text = prompt('review');

    expect(text).toContain('Not a rule a machine already enforces');
    expect(text).toContain('Duplicated Code');
    expect(text).toContain('Refused Bequest');
    expect(text).toContain('Grade a smell at most `minor`');
  });

  it('review: стандарты не поднимают severity и не гонят цикл', () => {
    const text = prompt('review');

    expect(text).toContain('Style never makes a change go back to development');
    expect(text).toContain('breach with no behavioural');
    expect(text).toContain('must still leave the verdict');
    expect(text).toContain('Only a defect whose cost you can put');
    expect(text).toContain("a skill's taste never raises a finding");
  });

  it('review: лишний ключ в находке сделал бы каждую блокирующей', () => {
    const text = prompt('review');

    expect(text).toContain('an extra key on a finding');
    expect(text).toContain('treats *every* finding');
  });

  it('стандарты ревью не просачиваются в остальные шаги', () => {
    const test = prompt('test');

    expect(test).not.toContain('Two passes, one verdict');
    expect(test).not.toContain('REVIEW-EXCEPTIONS.md');
    expect(prompt('resolve')).not.toContain('Two passes, one verdict');
  });

  it('resolve: TDD — правило шага, а не ссылка на скилл', () => {
    const text = flat(prompt('resolve'));

    expect(text).toContain('Tests are the specification');
    expect(text).toContain('watch it fail for the reason you expect');
    expect(text).toContain('a test that was already green before your change');
    expect(text).toContain('Never weaken, skip or delete an existing assertion');
    expect(text).toContain('cannot be asserted');
    expect(text).toContain('fix the scenario in your report');
  });

  it('TDD не просачивается в проверяющие шаги', () => {
    expect(flat(prompt('review'))).not.toContain('Tests are the specification');
    expect(flat(prompt('test'))).not.toContain('Tests are the specification');
  });

  it('report: read-only — ничего не запускает, вердикты проверки берёт из JSON и narrative', () => {
    const text = flat(prompt('report'));

    expect(text).toContain('**Do not execute anything**');
    expect(text).toContain('this step is read-only');
    expect(text).toContain(
      'verification results come from the step JSON and the narratives',
    );
    expect(text).toContain(
      'either re-check it by reading the code or name the source and the gap',
    );
    expect(text).not.toContain('re-measure');
    expect(text).not.toContain('Do not run heavy builds');
    expect(text).not.toContain('compact the shared memory');
  });

  it('уборка памяти не назначена ни одному шагу', () => {
    for (const step of ['report', 'resolve', 'review', 'test', 'pr'] as const) {
      expect(flat(prompt(step)), step).not.toContain('compact the shared memory');
      expect(flat(prompt(step)), step).not.toContain('memory_forget');
    }
  });

  it('чтение кода через линзы: у кого есть, у кого нет', () => {
    for (const step of ['refine', 'resolve', 'review', 'test'] as const) {
      const text = flat(prompt(step));

      expect(text, step).toContain('Read code with the lenses, not with grep');
      expect(text, step).toContain('lens_diagnostics');
    }
    expect(flat(prompt('report'))).not.toContain('Read code with the lenses');
    expect(flat(prompt('pr'))).not.toContain('Read code with the lenses');
  });

  it('review: повторный круг не открывает весь change set', () => {
    const retry = prompt('review', { attempt: 3 });

    expect(retry).toContain('re-verification round');
    expect(retry).toContain('paths those findings name plus the code this round used');
    expect(retry).toContain('rest of the change set was accepted in an earlier round');
    expect(retry).toContain('Finding nothing is a');
    expect(retry).toContain('does not belong in `findings`');
    expect(retry).toContain('no `test` step');
  });

  it('test: финальная проверка, не чинит код, при падении перезапускается разработка', () => {
    const text = prompt('test');

    expect(text).toContain('final verification only');
    expect(text).toContain('Playwright');
    expect(text.toLowerCase()).toContain('list of defects');
    expect(text.toLowerCase()).toContain('sends the change back to');
    expect(text).toContain('pass or fail');
    expect(text).toContain('.issue-step-result.json');
  });

  it('review: review_context renders the "Reviewer context" section; empty/other steps — no section', () => {
    const withContext = prompt('review', {
      reviewContext: 'Особое внимание к авторизации после сброса пароля',
    });

    expect(withContext).toContain('Reviewer context');
    expect(withContext).toContain('Особое внимание к авторизации после сброса пароля');

    expect(prompt('review')).not.toContain('Reviewer context');
    expect(prompt('resolve', { reviewContext: 'X' })).not.toContain(
      'Reviewer context',
    );
  });

  it('pr: PR role + push/MR ban', () => {
    const text = prompt('pr');

    expect(text).toContain('PR');
    expect(text).toContain('READ-ONLY');
  });

  it.each(['refine', 'resolve', 'review', 'test', 'pr'] as PipelineStep[])(
    '%s: required "Output contract" block + .issue-step-result.json',
    (step) => {
      const text = prompt(step);

      expect(text).toContain('Output contract');
      expect(text).toContain('.issue-step-result.json');
    },
  );

  it.each(['refine', 'resolve', 'review', 'test', 'pr'] as PipelineStep[])(
    '%s: граница шага подключена раньше возможностей, блока Memory нет',
    (step) => {
      const text = prompt(step);
      const scope = text.indexOf('One step, one axis');
      const capabilities = text.indexOf('## Tools you have');

      expect(scope).toBeGreaterThan(-1);
      expect(scope).toBeLessThan(capabilities);
      expect(text).not.toContain('## Memory');
    },
  );

  it('feedback: inserted when present, absent when null', () => {
    const withFeedback = prompt('resolve', { feedback: 'НЕ ТОТ ФАЙЛ' });
    expect(withFeedback).toContain('НЕ ТОТ ФАЙЛ');
    expect(withFeedback).toContain('Previous step feedback');

    const withoutFeedback = prompt('resolve');
    expect(withoutFeedback).not.toContain('Previous step feedback');
  });

  it('previousOutcome: section inserted when present, absent otherwise', () => {
    const outcome = 'Previous iteration #1 (status pass): done.\nResult document:\nX';
    const withOutcome = prompt('resolve', { previousOutcome: outcome });

    expect(withOutcome).toContain(
      'Previous iteration outcome (build on it, do not redo from scratch):',
    );
    expect(withOutcome).toContain('Previous iteration #1 (status pass): done.');

    const withoutOutcome = prompt('resolve');
    expect(withoutOutcome).not.toContain('Previous iteration outcome');

    const emptyOutcome = prompt('resolve', { previousOutcome: '' });
    expect(emptyOutcome).not.toContain('Previous iteration outcome');
  });

  it('resolve: знает даунстрим-гейты и не дублирует их', () => {
    const text = prompt('resolve', { pipelineSteps: ['refine','resolve','review','test','pr'] });
    expect(text).toContain('Downstream verification steps run AFTER you');
    expect(text).toContain('do NOT duplicate');
    expect(text).toContain('Playwright');
    expect(text).toContain('source code only');
  });

  it('resolve: без даунстрим review/test — примечания нет', () => {
    const text = prompt('resolve', { pipelineSteps: ['refine','resolve'] });
    expect(text).not.toContain('Downstream verification steps');
    expect(text).not.toContain('do NOT duplicate');
  });

  it('refine: согласует план с даунстрим-гейтами', () => {
    const text = prompt('refine', { pipelineSteps: ['refine','resolve','review','test','pr'] });
    expect(text).toContain('Enabled pipeline for this run');
    expect(text).toContain('Coordinate your plan with these steps');
    expect(text).toContain('do NOT duplicate');
    expect(text).toContain('Playwright');
  });

  it('refine: resolve — FINAL gate, когда test не включён', () => {
    const text = prompt('refine', { pipelineSteps: ['refine','resolve'] });
    expect(text).toContain('Enabled pipeline for this run');
    expect(text).toContain('FINAL');
    expect(text).toContain('FULL test suite');
  });

  it('determinism: same input → same string', () => {
    expect(prompt('review')).toBe(prompt('review'));
    expect(prompt('resolve', { feedback: 'x' })).toBe(
      prompt('resolve', { feedback: 'x' }),
    );
  });

  it('attachmentPaths: секция Uploaded files выводится, пусто — нет', () => {
    const withFiles = prompt('resolve', {
      attachmentPaths: ['attachments/a.txt', 'attachments/iteration-2/b.png'],
    });
    expect(withFiles).toContain(
      'Uploaded files (already in the working folder):',
    );
    expect(withFiles).toContain('- attachments/a.txt');
    expect(withFiles).toContain('- attachments/iteration-2/b.png');
    expect(withFiles).toContain('Read them before solving.');

    expect(prompt('resolve', { attachmentPaths: [] })).not.toContain(
      'Uploaded files',
    );
    expect(prompt('resolve')).not.toContain('Uploaded files');
  });
});

describe('refine execution & staged prompts', () => {
  const stagedInput: StagePromptInput = {
    issueTitle: base.issueTitle,
    description: base.description,
    jiraText: base.jiraText,
    context: base.context,
    feedback: null,
    refinedPlan: 'План: сделать X, затем Y',
    repoPaths: base.repoPaths,
    desiredResult: 'md',
    previousOutcome: null,
    attachmentPaths: [],
  };

  it('refine: asks for an execution recommendation (single | stages, без wave)', () => {
    const text = prompt('refine');

    expect(text).toContain('execution');
    expect(text).toContain('"mode": "single | stages"');
    expect(text).toContain('single');
    expect(text).not.toContain('"room"');
  });

  it('resolve: refinedPlan renders the "Task brief" section', () => {
    const text = prompt('resolve', { refinedPlan: 'План из refine' });

    expect(text).toContain('Task brief');
    expect(text).toContain('План из refine');
  });

  it('resolve: Task brief называет plan.md полным брифом, инлайн — только часть', () => {
    const text = prompt('resolve', { refinedPlan: 'План из refine' });

    expect(text).toContain('`plan.md` at the working-folder root is this brief');
    expect(flat(text)).toContain('read `plan.md` in full before touching code');
  });

  it('волна: финальный lead принимает FINAL-решение по summary исполнителей', () => {
    const text = buildStagedFinalCoordinatorPrompt(stagedInput, {
      kind: 'wave',
      workers: [
        { index: 1, summary: 'frontend done' },
        { index: 2, summary: 'backend done' },
      ],
    });

    expect(text).toContain('LEAD');
    expect(text).toContain('FINAL');
    expect(text).toContain('frontend done');
    expect(text).toContain('backend done');
    expect(text).toContain('.issue-step-result.json');
  });

  it('волна: даунстрим-гейты видны финальному лиду', () => {
    const text = buildStagedFinalCoordinatorPrompt(
      { ...stagedInput, pipelineSteps: ['refine','resolve','review','test','pr'] },
      { kind: 'wave', workers: [{ index: 1, summary: 'frontend done' }] },
    );

    expect(text).toContain('Downstream verification steps run AFTER you');
  });
});

describe('staged prompts', () => {
  const stage: NormalizedStage = {
    index: 1,
    name: 'Сбор контекста',
    task: 'собрать контекст',
    executors: 2,
    decomposition: ['frontend', 'backend'],
  };

  const stagedInput: StagePromptInput = {
    issueTitle: base.issueTitle,
    description: base.description,
    jiraText: base.jiraText,
    context: base.context,
    feedback: null,
    refinedPlan: 'План: сделать X, затем Y',
    repoPaths: base.repoPaths,
    desiredResult: 'md',
    previousOutcome: null,
    attachmentPaths: [],
  };

  it('refine: mentions the plan.md artifact and the stages mode', () => {
    const text = prompt('refine');

    expect(text).toContain('plan.md');
    expect(text).toContain('stages');
    expect(text).toContain('.issue-step-result.json');
  });

  it('staged resolve: аккаунт есть у воркера, координатора, solo и финального lead', () => {
    const withAccount: StagePromptInput = {
      ...stagedInput,
      credentials: 'https://dev.example.com · robot · secret',
    };
    const texts = [
      buildStageWorkerPrompt(withAccount, stage, { index: 0, task: 'frontend' }, 2),
      buildStageCoordinatorPrompt(withAccount, stage, [
        { index: 0, summary: 'frontend done' },
      ]),
      buildStageSoloPrompt(withAccount, stage),
      buildStagedFinalCoordinatorPrompt(withAccount, {
        kind: 'stages',
        outcomes: [{ stage, outcome: 'stage 1 done' }],
      }),
    ];

    for (const text of texts) {
      expect(text).toContain('Test account for this repository');
      expect(text).toContain('https://dev.example.com · robot · secret');
    }
  });

  it('staged resolve: правила вождения страницей есть у всех ролей resolve', () => {
    const texts = [
      buildStageWorkerPrompt(stagedInput, stage, { index: 0, task: 'frontend' }, 2),
      buildStageCoordinatorPrompt(stagedInput, stage, [
        { index: 0, summary: 'frontend done' },
      ]),
      buildStageSoloPrompt(stagedInput, stage),
      buildStagedFinalCoordinatorPrompt(stagedInput, {
        kind: 'stages',
        outcomes: [{ stage, outcome: 'stage 1 done' }],
      }),
    ];

    for (const text of texts) {
      expect(text).toContain('Driving a page');
    }
  });

  it('stage worker: stage name, peer-not-lead, own stage-worker file', () => {
    const text = buildStageWorkerPrompt(
      stagedInput,
      stage,
      { index: 1, task: 'backend' },
      2,
    );

    expect(text).toContain('NOT the lead');
    expect(text).toContain('Сбор контекста');
    expect(text).toContain('Sub-task 2 of 2: backend');
    expect(text).toContain('.issue-stage-1-worker-2.json');
    expect(text).not.toContain('.issue-step-result.json');
    expect(text).toContain('the tests covering');
    expect(text).toContain('Push is FORBIDDEN');
    expect(text).toContain('stage coordinator');
    expect(text).toContain('read their outcome files');
    expect(text).toContain('`codemode` — prefer it over a pile of single calls');
  });

  it('stage worker: воркер тоже знает, что полный бриф — plan.md', () => {
    const text = buildStageWorkerPrompt(
      stagedInput,
      stage,
      { index: 1, task: 'backend' },
      2,
    );

    expect(text).toContain('План: сделать X, затем Y');
    expect(text).toContain('`plan.md` at the working-folder root is this brief');
    expect(flat(text)).toContain("this worker's own brief file");
    expect(flat(text)).toContain('the full `plan.md` stays readable on disk');
  });

  it('волна: исполнитель знает, что координатора этапа нет и интегрирует финальный lead', () => {
    const text = buildStageWorkerPrompt(
      stagedInput,
      stage,
      { index: 1, task: 'backend' },
      2,
      true,
    );

    expect(text).toContain('NOT the lead');
    expect(text).toContain('no stage coordinator');
    expect(text).toContain('final lead');
    expect(text).not.toContain('read their outcome files');
  });

  it('stage coordinator: integrates workers, stage file; без блока Memory', () => {
    const text = buildStageCoordinatorPrompt(stagedInput, stage, [
      { index: 0, summary: 'frontend done' },
      { index: 1, summary: 'backend done' },
    ]);

    expect(text).toContain('Сбор контекста');
    expect(text).toContain('frontend done');
    expect(text).toContain('backend done');
    expect(text).toContain('.issue-stage-1.json');
    expect(text).toContain('verdict does not go to memory');
    expect(text).not.toContain('## Memory');
    expect(text).not.toContain('memory_search');
  });

  it('stage solo (executors=1): роль единственного исполнителя, файл этапа; без интеграции исполнителей', () => {
    const text = buildStageSoloPrompt(stagedInput, stage);

    expect(text).toContain('the only worker of stage 1');
    expect(text).toContain('there are no other workers and no stage coordinator');
    expect(text).toContain('Сбор контекста');
    expect(text).toContain('.issue-stage-1.json');
    expect(text).toContain('verdict does not go to memory');
    expect(text).not.toContain('## Memory');
    expect(text).not.toContain('memory_search');
    expect(text).not.toContain('Role: coordinator');
    expect(text).not.toContain("Integrate the workers' changes");
    expect(text).toContain('This is NOT the step result');
  });

  it('final lead: integrates all stage outcomes + final report, без HTML-deliverable', () => {
    const text = buildStagedFinalCoordinatorPrompt(stagedInput, {
      kind: 'stages',
      outcomes: [
        { stage, outcome: 'stage 1 done' },
        {
          stage: { ...stage, index: 2, name: 'Починка', executors: 1 },
          outcome: 'stage 2 done',
        },
      ],
    });

    expect(text).toContain('LEAD');
    expect(text).toContain('FINAL');
    expect(text).toContain('stage 1 done');
    expect(text).toContain('stage 2 done');
    expect(text).not.toContain('report.md');
    expect(text).not.toContain('report.html');
    expect(text).toContain('.issue-step-result.json');
    expect(text).toContain('Start from the summaries above');
    expect(text).not.toContain('the files are the truth');
    expect(text).not.toContain('## Memory');
    expect(text).not.toContain('memory_search');
  });

  it('staged resolve без test: полный suite один раз у финального lead, lead/solo/воркер этапа — только свой scope', () => {
    const noTest: StagePromptInput = {
      ...stagedInput,
      pipelineSteps: ['refine', 'resolve', 'review', 'pr'],
    };
    const final = buildStagedFinalCoordinatorPrompt(noTest, {
      kind: 'stages',
      outcomes: [{ stage, outcome: 'stage 1 done' }],
    });
    expect(final).toContain('your own verification is the FINAL gate');
    expect(final).toContain(
      'the FULL test suite and — when the change is user-visible — an end-to-end check of it',
    );

    for (const text of [
      buildStageCoordinatorPrompt(noTest, stage, [{ index: 1, summary: 'done' }]),
      buildStageSoloPrompt(noTest, stage),
      buildStageWorkerPrompt(noTest, stage, { index: 0, task: 'frontend' }, 2),
    ]) {
      expect(text).toContain('the final lead runs the FULL test suite once');
      expect(text).not.toContain('your own verification is the FINAL gate');
    }
  });
});

describe('prompt hygiene — роль видит всё, что нужно именно ей', () => {
  const steps: PipelineStep[] = ['refine', 'resolve', 'review', 'test', 'pr'];
  const stage: NormalizedStage = {
    index: 1,
    name: 'Сбор контекста',
    task: 'собрать контекст',
    executors: 2,
    decomposition: ['frontend', 'backend'],
  };
  const full: StagePromptInput = {
    issueTitle: 'Поправить вход',
    description: 'Описание',
    jiraText: 'Jira',
    context: 'Контекст итерации',
    feedback: 'верните кэш',
    refinedPlan: 'План',
    repoPaths: ['/workspaces/issue-1/app'],
    desiredResult: 'md',
    previousOutcome: 'Previous iteration #1 (status fail): кэш не сброшен.',
    attachmentPaths: ['attachments/spec.pdf'],
    stateDigest: [
      {
        repoPath: '/workspaces/issue-1/app',
        changedFiles: ['src/login.ts'],
        diffSummary: '1 file changed, 12 insertions(+)',
        omittedFiles: 0,
      },
    ],
    pipelineSteps: steps,
    devServerPort: 4321,
  };
  const stagedTexts = (): string[] => [
    buildStageWorkerPrompt(full, stage, { index: 0, task: 'frontend' }, 2),
    buildStageCoordinatorPrompt(full, stage, [{ index: 1, summary: 'frontend done' }]),
    buildStageSoloPrompt(full, stage),
    buildStagedFinalCoordinatorPrompt(full, {
      kind: 'stages',
      outcomes: [{ stage, outcome: 'stage done' }],
    }),
  ];

  it('каждая роль видит рабочее состояние', () => {
    for (const text of stagedTexts()) {
      expect(text).toContain('Working copy right now');
    }
  });

  it('общие фрагменты доезжают до каждой роли ровно один раз', () => {
    const texts = [
      ...steps.map((step) => prompt(step, { pipelineSteps: steps })),
      ...stagedTexts(),
    ];

    for (const text of texts) {
      expect(text).toContain('## Tools you have');
      expect(text).toContain('web-search');
      expect(text.match(/## Tools you have/g)).toHaveLength(1);
      expect(text).not.toContain('## Memory');
    }
  });

  it.each(steps)('%s: пути репозиториев и место в конвейере', (step) => {
    const text = prompt(step, { pipelineSteps: steps });

    expect(text).toContain(`Pipeline step: ${step}.`);
    expect(text).toContain(
      'Enabled pipeline for this run: refine → resolve → review → test → pr.',
    );
    expect(text).toContain('- /workspaces/issue-1/app');
  });

  it('staged: разметка create MR доходит до каждой роли', () => {
    const withTargets: StagePromptInput = {
      ...full,
      prTargets: [
        { path: '/workspaces/issue-1/app', repoUrl: 'https://git.example.com/scm/project/app.git', baseBranch: 'dev', createMr: true },
      ],
    };
    const texts = [
      buildStageWorkerPrompt(withTargets, stage, { index: 0, task: 'frontend' }, 2),
      buildStageCoordinatorPrompt(withTargets, stage, [
        { index: 1, summary: 'done' },
      ]),
      buildStageSoloPrompt(withTargets, stage),
      buildStagedFinalCoordinatorPrompt(withTargets, {
        kind: 'stages',
        outcomes: [{ stage, outcome: 'done' }],
      }),
    ];

    for (const text of texts) {
      expect(text).toContain('- /workspaces/issue-1/app — create MR: yes');
    }
  });

  it('staged: без целей публикации разметки MR нет (обратная совместимость)', () => {
    for (const text of stagedTexts()) {
      expect(text).not.toContain('— create MR:');
    }
  });

  it('ни один промпт не оставляет нерезолвленных плейсхолдеров', () => {
    const texts = [
      ...steps.map((step) =>
        prompt(step, {
          pipelineSteps: steps,
          devServerPort: 4321,
          desiredResult: 'md',
          refinedPlan: 'План',
          previousOutcome: 'итог',
          attachmentPaths: ['attachments/spec.pdf'],
          reviewContext: 'контекст ревьюера',
          prTargets: [
            { path: '/workspaces/issue-1/app', repoUrl: 'https://git.example.com/scm/project/app.git', baseBranch: 'main', createMr: true },
          ],
        }),
      ),
      ...stagedTexts(),
    ];

    for (const text of texts) {
      expect(text).not.toContain('{{');
    }
  });

  it('staged: задача, вложения и итог прошлой итерации доходят до каждой роли', () => {
    for (const text of stagedTexts()) {
      expect(text).toContain('Task: Поправить вход');
      expect(text).toContain('Uploaded files (already in the working folder):');
      expect(text).toContain('- attachments/spec.pdf');
      expect(text).toContain('Previous iteration outcome');
      expect(text).toContain('кэш не сброшен');
      expect(text).toContain('http://localhost:4321');
    }
  });

  it('staged: исполнителю и лиду видно, какие гейты идут после них', () => {
    for (const text of stagedTexts()) {
      expect(text).toContain('Downstream verification steps run AFTER');
      expect(text).toContain('Playwright');
    }
  });

  it('финальный lead волны: карта файлов исполнителей + output contract', () => {
    const text = buildStagedFinalCoordinatorPrompt(full, {
      kind: 'wave',
      workers: [
        { index: 1, summary: 'frontend done' },
        { index: 2, summary: 'backend done' },
      ],
    });

    expect(text).toContain('`.issue-stage-1-worker-1.json`: frontend done');
    expect(text).toContain('`.issue-stage-1-worker-2.json`: backend done');
    expect(text).toContain('Output contract');
  });

  it('test: живой dev-сервер — URL; нет порта — поднять самому', () => {
    expect(prompt('test', { devServerPort: 4321 })).toContain(
      'http://localhost:4321',
    );
    expect(prompt('test')).toContain('No dev server is running');
  });

  it('test: лимит попыток рендерится из кода, а не «as many times as needed»', () => {
    const text = prompt('test');

    expect(text).toContain(`${MAX_PIPELINE_ATTEMPTS} development attempts`);
    expect(text).toContain('never waits for a human');
    expect(text).not.toContain('as many times as needed');
    expect(text).not.toContain('{{');
  });

  it('test: первая попытка — регрессионный гейт (сюит ONCE), повторная — сначала прошлые находки', () => {
    const first = prompt('test');

    expect(first).toContain('verification attempt 1 of');
    expect(first).toContain('build and test suite ONCE');
    expect(first).toContain('regression gate');
    expect(first).not.toContain('FULL matrix');
    expect(first).not.toContain('re-verification round');

    const retry = prompt('test', { attempt: 3 });

    expect(retry).toContain(
      `verification attempt 3 of ${MAX_PIPELINE_ATTEMPTS}`,
    );
    expect(retry).toContain('re-verification round');
    expect(retry).toContain('previous-step');
    expect(retry).toContain('Re-run the suite and re-check the named findings');
    expect(flat(retry)).toContain(
      'a round that touched only prose gets the prose re-check',
    );
    expect(retry).not.toContain('only when the round changed executable code');
    expect(retry).not.toContain('{{');

    const reviewRetry = prompt('review', { attempt: 3 });

    expect(reviewRetry).toContain('Re-check the named findings');
    expect(reviewRetry).not.toContain('Re-run the suite');
  });

  it('test: гейт верификации и сценарии resolve в промпте', () => {
    const text = prompt('test');

    expect(text).toContain('build and test suite ONCE');
    expect(text).toContain('regression gate');
    expect(text).not.toContain('FULL matrix');
    expect(text).not.toContain(
      "Resolve's reported scenarios — claims to confirm in the running application:",
    );

    const withScenarios = prompt('test', {
      resolveScenarios: [
        {
          name: 'Вход после сброса пароля',
          expected: 'форма открывается',
          actual: 'открылась',
        },
        { name: 'Сценарий без деталей' },
      ],
    });

    expect(withScenarios).toContain(
      "Resolve's reported scenarios — claims to confirm in the running application:",
    );
    expect(withScenarios).toContain(
      '- Вход после сброса пароля: форма открывается — открылась',
    );
    expect(withScenarios).toContain('- Сценарий без деталей');
  });

  it('test/review: проход обязан отдать ВЕСЬ список дефектов', () => {
    for (const step of ['test', 'review'] as const) {
      const text = prompt(step);

      expect(text).toContain('COMPLETE list');
      expect(text).toContain('not its first');
    }
  });

  it('test: браузер — свой Playwright, иначе общий из образа (без установки в репо)', () => {
    const text = prompt('test');

    expect(text).toContain('playwright screenshot --full-page');
    expect(text).toContain('NODE_PATH=$(npm root -g)');
    expect(text).toContain("args: ['--no-sandbox']");
    expect(text).toContain('/opt/ms-playwright');
    expect(text).toContain('pw-browsers.sh');
    expect(text).not.toContain("Never borrow Playwright");
  });

  it('память: вердикт шага test живёт в result-файле, блока Memory нет', () => {
    const text = prompt('test');

    expect(text).toContain('Report the verdict as the output contract below describes');
    expect(text).not.toContain('## Memory');
    expect(text).not.toContain('round verdicts');
    expect(text).not.toContain('[[resolve]]');
  });

  it('pr: диф рабочего дерева (коммитит бэкенд после шага) + цели публикации', () => {
    const text = prompt('pr', {
      prTargets: [
        {
          path: '/workspaces/issue-1/app',
          repoUrl: 'https://git.example.com/scm/project/app.git',
          baseBranch: 'release-7',
          createMr: true,
        },
      ],
    });

    expect(text).toContain('git status --porcelain');
    expect(text).toContain('nothing is committed yet');
    expect(text).toContain(
      '/workspaces/issue-1/app — repository_url `https://git.example.com/scm/project/app.git`, base `release-7`, create MR: yes',
    );
    expect(text).not.toContain('<base>...HEAD');
  });

  it('pr: без репозиториев — публиковать нечего', () => {
    expect(prompt('pr', { prTargets: [] })).toContain('nothing to publish');
  });

  it('output contract: форма scenarios/findings, без недосягаемых ссылок', () => {
    const text = prompt('resolve');

    expect(text).toContain('"expected"');
    expect(text).toContain('"severity"');
    expect(text).not.toContain('ISSUE_RESOLVER_PLAN');
  });

  it('refine: число параллельных исполнителей из shared, без противоречивых «prefer»', () => {
    const text = prompt('refine');

    expect(text).toContain(`at most ${DEFAULT_MAX_EXECUTORS} at the same moment`);
    expect(text).toContain('One stage with several executors is a single parallel wave');
    expect(text).not.toContain('MAX 3 AGENTS PARALLEL');
    expect(text).not.toContain('Prefer `single`');
    expect(text).not.toContain('Prefer room or stages');
  });

  it('review: читает change set и отчёт предыдущего шага', () => {
    const text = prompt('review');

    expect(text).toContain('git status --porcelain');
    expect(text).toContain('the execution step');
  });

  it('review: diff + callers, полный файл — только для спорного утверждения', () => {
    const text = flat(prompt('review'));

    expect(text).toContain('The diff plus the enclosing symbols and the callers of what changed');
    expect(text).toContain('Open a full file only for a contested claim');
    expect(text).toContain('regressions in the callers of what changed');
    expect(text).not.toContain('read to its end');
    expect(text).not.toContain('not just the diff hunks');
  });
});

describe('buildStepPrompt — report агент (E18–E21)', () => {
  it('report: 0 итераций → пометка «нет narratives» + фолбек на engine summaries', () => {
    const text = prompt('report', { iterationCount: 0 });

    expect(text.toLowerCase()).toContain('no iteration');
    expect(text).not.toContain('iterations/1/');
    expect(text).toContain('report-');
    expect(text).toContain('Engine summaries');
  });

  it('report: 2 итерации → обе папки narratives перечислены', () => {
    const text = prompt('report', { iterationCount: 2 });

    expect(text).toContain('iterations/1/');
    expect(text).toContain('iterations/2/');
    expect(text).not.toContain('iterations/3/');
  });

  it('report: плейсхолдер ITERATION_NARRATIVES отрендерен, а не оставлен как {{...}}', () => {
    const text = prompt('report', { iterationCount: 1 });

    expect(text).not.toContain('{{ITERATION_NARRATIVES}}');
    expect(text).toContain('narratives');
    expect(text).toContain('iterations/1/');
  });

  it('report: агент читает шаговые narrative-файлы .<step>.md', () => {
    const text = prompt('report', { iterationCount: 1 });

    for (const name of ['.refine.md', '.resolve.md', '.review.md', '.test.md', '.pr.md']) {
      expect(text).toContain(name);
    }
  });

  it('report: страницу собирает движок, агент пишет md + json', () => {
    const text = prompt('report', { iterationCount: 1 });

    const answerAt = text.indexOf('## Answer');
    const executionAt = text.indexOf('## Execution details');
    expect(answerAt).toBeGreaterThan(-1);
    expect(executionAt).toBeGreaterThan(answerAt);

    expect(text).toMatch(/never authored/i);
    expect(text).not.toContain('### Iteration timeline');
    expect(text).not.toContain('### Steps and outcomes');
    expect(text).toMatch(/No retelling of the run/);
    expect(text).toContain('Do not write HTML, CSS or base64');
    expect(text).toContain('`report.json`');
    expect(text).not.toContain('data-slot');
    expect(text).not.toContain('base64 <img>');
    expect(text).not.toContain('partial/<');
    expect(text).not.toMatch(/## Iteration \d+/);
    expect(text).not.toContain('### Plan (refine)');
    expect(text).toContain('Evidence placement');
    expect(text).toContain('A documented measurement is verified');
    expect(text).toContain('Structured facts come from the step JSON');
    for (const kind of ['flow', 'bars', 'matrix', 'svg']) {
      expect(text).toContain(`\`${kind}\``);
    }
    expect(text).toMatch(/Never draw the process/);
    expect(text).not.toMatch(/`timeline` \|/);
    expect(text).toContain('Collapsing loses nothing');
  });

  it('report: артефакты пересобираются с нуля, чек-лист не требует ручного html', () => {
    const text = prompt('report', { iterationCount: 1 });

    expect(text).toContain('Rebuild, never patch');
    expect(text).toMatch(/previous run's draft/);
    expect(text).toMatch(/again, in full, with `write`/);
    expect(text).toMatch(/stale timestamp is a bug/);

    expect(text).toMatch(/previous report is never a source/i);
    expect(text).toMatch(/iteration-results\/\*\*\/report/);
    expect(text).toMatch(/reports\/\*\*/);
    expect(text).toMatch(/no\s+previous report was read as a source/i);

    expect(text).toContain('Final self-check');
    const checklistAt = text.indexOf('## Final self-check');
    const outputAt = text.indexOf('## Output: `.issue-step-result.json`');
    expect(checklistAt).toBeGreaterThan(outputAt);
    expect(text).toMatch(/Written from scratch, once each/);
    expect(text).toMatch(/Structure declared, media cited/);
    expect(text).toMatch(/markdown image right after it/);
    expect(text).not.toMatch(/grep -c 'target="_blank"'/);
    expect(text).not.toMatch(/Budget respected/);
  });

  it('report: краткий русский вердикт-first, JSON — primary, без git-переоткрытия', () => {
    const text = prompt('report', { iterationCount: 1 });
    const f = flat(text);

    expect(text).toContain('Write `report.md` in Russian, brief, no mixed English jargon');
    expect(text).toContain('Engine summaries — PRIMARY');
    expect(f).toContain('The change set comes from the step JSON and the working-state digest');
    expect(f).toContain('Iteration narratives — only for what the JSON lacks');
    expect(text).toContain('`diagrams` are OPTIONAL');
    expect(f).toContain('collect the existing proof shots from test/resolve');
    expect(text).not.toContain('Read every file');
    expect(text).not.toContain('Surface every one of them');
    expect(text).not.toContain('Cite every file in `screenshots/`');
    expect(text).not.toContain('### Reproduction');
    expect(text).not.toContain('reproduction recipe');
  });

  it('report: одна диаграмма в двух формах — ASCII md / SVG html, glyph-структура', () => {
    const text = prompt('report', { iterationCount: 1 });

    expect(text).toContain('`glyph`');
    expect(text).toContain('verdict first');
    expect(text).toMatch(/monospace ASCII or\s+a Markdown table/);
    expect(text).toContain('the engine draws as inline `<svg>`');
    expect(text).toContain('one carrier per shape');
    expect(text).toContain('`frontend-design`');
    expect(text).toContain('`theme-factory`');
    expect(text).toContain('`artifact-style`');
    expect(text).toContain('The `artifact-style` skill owns the artifact contract');
    expect(text).toContain('machine-readable Markdown or');
    expect(text).toContain('`diagrams` are OPTIONAL');

    const skill = readFileSync(
      join(homedir(), '.agents', 'skills', 'artifact-style', 'SKILL.md'),
      'utf-8',
    );
    expect(skill).toMatch(/caveman/);
    expect(skill).toMatch(/ultracave/);
    expect(skill).toMatch(/megacave/);
    expect(skill).toMatch(/ponytail/);
    expect(skill).toMatch(/monospace ASCII art or a Markdown table/);
  });

  it('модель/провайдер не называются ни в одном артефакте', () => {
    const text = prompt('report', { iterationCount: 1 });

    expect(text).not.toMatch(/model used/i);
    expect(text).toContain('No model or provider name');
    expect(text).not.toContain('**Model:**');
    expect(text).toMatch(/step \+ iteration/);
    expect(text).toContain('No model or provider name in an artifact');
    expect(text).toContain('provider/model-id');
    const resolveText = prompt('resolve');
    expect(resolveText).toContain('No model or provider name in an artifact');
    expect(resolveText).not.toMatch(/model used/i);
    expect(resolveText).not.toContain('**Model:**');
  });

  it('report: контракт артефакта живёт в скилле artifact-style, промпт ссылается на него', () => {
    const text = prompt('report');

    expect(text).toContain('`artifact-style`');
    expect(text).toContain('the artifact contract outranks them and any example file a skill links to');
    expect(text).toMatch(/never authored/i);
    expect(text).toMatch(/self-contained/);
    expect(text).not.toMatch(/highlight\.js|chart\.js/);

    const skill = readFileSync(
      join(homedir(), '.agents', 'skills', 'artifact-style', 'SKILL.md'),
      'utf-8',
    );
    expect(skill).toMatch(/any installed skill/i);
    expect(skill).toMatch(/tailwind|jsdelivr|mermaid/i);
    expect(skill).toMatch(/CDN|diagram librar/i);
    expect(skill).toMatch(/no external fonts/);
    expect(skill).toMatch(/brevity/i);
    expect(skill).toMatch(/in Russian/);
  });

  it('каждый шаговый промпт велит писать narrative в iterations/<n>/', () => {
    for (const step of ['refine', 'resolve', 'review', 'test', 'pr'] as PipelineStep[]) {
      expect(prompt(step)).toContain('iterations/<n>/');
    }
  });
});

describe('память исключена из промптов шагов', () => {
  it('шаговый промпт не несёт блока Memory с тегами и ссылками', () => {
    const prompt = buildStepPrompt({
      step: 'review',
      issueTitle: 'T',
      description: '',
      jiraText: null,
      context: '',
      feedback: null,
      repoPaths: [],
      iterationCount: 1,
    });

    expect(prompt).not.toContain('## Memory');
    expect(prompt).not.toContain('memory_search');
    expect(prompt).not.toContain('#decision');
    expect(prompt).not.toContain('[[issue-');
  });

  it('system-append фиксирует файл как единственный deliverable', () => {
    expect(STEP_SYSTEM_APPEND).toContain('.issue-step-result.json');
    expect(STEP_SYSTEM_APPEND).toContain('not a deliverable');
  });
});

describe('previousAttemptFeedback — blockers never get cut', () => {
  const finding = (
    severity: 'minor' | 'major' | 'critical',
    title: string,
  ) => ({ severity, title });

  const report = (findings: ReturnType<typeof finding>[]) => ({
    status: 'fail' as const,
    summary: 'defects',
    findings,
  });

  it('puts a late major first, ahead of the non-blocking tail', () => {
    const findings = [
      ...Array.from({ length: 25 }, (_, i) => finding('minor', `nit ${i + 1}`)),
      finding('major', 'late blocker'),
    ];

    const text = previousAttemptFeedback('review', report(findings)) ?? '';
    const lines = text.split('\n');

    expect(lines[4]).toContain('[major] late blocker');
    expect(text).toContain('6 more non-blocking findings');
    expect(text).not.toContain('[minor] nit 26');
  });

  it('keeps every blocker even when they alone exceed the cap', () => {
    const findings = Array.from({ length: 25 }, (_, i) =>
      finding('critical', `blocker ${i + 1}`),
    );

    const text = previousAttemptFeedback('test', report(findings)) ?? '';

    expect(text).toContain('[critical] blocker 25');
    expect(text).not.toContain('non-blocking findings');
  });

  it('reports how many non-blocking findings were left out', () => {
    const findings = Array.from({ length: 23 }, (_, i) =>
      finding('minor', `nit ${i + 1}`),
    );

    const text = previousAttemptFeedback('review', report(findings)) ?? '';

    expect(text).toContain('3 more non-blocking findings');
  });
});

describe('output contract per role', () => {
  const core = 'Either way the file is the single source of truth';
  const narrative = '## The narrative — what JSON cannot carry';
  const findings = '- `findings`: defects and risks you hand downstream';
  const decisions = '- `decisions`: autonomous choices you made this step';
  const reuse = "## Reusing an earlier step's evidence";
  const publishing = "Publishing is the backend's job";
  const style = '**No model or provider name in an artifact.**';

  it('every JSON role gets the core and the artifact style', () => {
    for (const step of ['refine', 'resolve', 'review', 'test', 'pr', 'report'] as const) {
      const text = prompt(step);
      expect(text).toContain(core);
      expect(text).toContain(style);
    }
  });

  it('refine: narrative and decisions, no findings ladder, reuse or publishing', () => {
    const text = prompt('refine');
    expect(text).toContain(narrative);
    expect(text).toContain(decisions);
    expect(text).not.toContain(findings);
    expect(text).not.toContain(reuse);
    expect(text).not.toContain(publishing);
  });

  it('resolve: every section', () => {
    const text = prompt('resolve');
    for (const section of [narrative, findings, decisions, reuse, publishing]) {
      expect(text).toContain(section);
    }
  });

  it('review and test: findings, reuse, publishing, no decisions doc', () => {
    for (const step of ['review', 'test'] as const) {
      const text = prompt(step);
      expect(text).toContain(narrative);
      expect(text).toContain(findings);
      expect(text).toContain(reuse);
      expect(text).toContain(publishing);
      expect(text).not.toContain(decisions);
    }
  });

  it('pr: decisions, reuse, publishing, no findings ladder', () => {
    const text = prompt('pr');
    expect(text).toContain(narrative);
    expect(text).toContain(decisions);
    expect(text).toContain(reuse);
    expect(text).toContain(publishing);
    expect(text).not.toContain(findings);
  });

  it('report: core and style only — it writes no step narrative and owns its reuse policy', () => {
    const text = prompt('report');
    expect(text).not.toContain(narrative);
    expect(text).not.toContain(findings);
    expect(text).not.toContain(decisions);
    expect(text).not.toContain(reuse);
    expect(text).not.toContain(publishing);
  });

  it('the final lead carries the resolve contract; stage workers carry their own', () => {
    const stage: NormalizedStage = {
      index: 1,
      name: 'stage',
      task: 'task',
      executors: 1,
      decomposition: ['frontend'],
    };
    const input: StagePromptInput = {
      issueTitle: base.issueTitle,
      description: base.description,
      jiraText: base.jiraText,
      context: base.context,
      feedback: null,
      refinedPlan: 'plan',
      repoPaths: base.repoPaths,
      desiredResult: 'md',
      previousOutcome: null,
      attachmentPaths: [],
    };
    expect(
      buildStageWorkerPrompt(input, stage, { index: 0, task: 'frontend' }, 1),
    ).not.toContain(core);
    expect(buildStageSoloPrompt(input, stage)).not.toContain(core);
    expect(
      buildStagedFinalCoordinatorPrompt(input, {
        kind: 'stages',
        outcomes: [{ stage, outcome: 'stage 1 done' }],
      }),
    ).toContain(findings);
  });
});

describe('codemode directive and test delegation', () => {
  it('capabilities requires shaping script output, not dumping it', () => {
    const text = prompt('test');
    expect(text).toContain('return only the answer you need');
    expect(text).toContain('read that file with offset/limit');
    expect(STEP_SYSTEM_APPEND).not.toContain('codemode');
  });

  it('test delegates the browser matrix to a worker child', () => {
    expect(prompt('test')).toContain('The browser matrix belongs to a child');
  });
});
