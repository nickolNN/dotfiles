#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.slice(2).some((a) => a === '-h' || a === '--help')) {
  console.log(`buran analog — облёт аналога (БТС-002): сквозной прогон живой задачи.

Создаёт временный git-репозиторий, заводит задачу через живой backend,
ведёт конвейер и отвечает за человека только на интерактивном refine.
Вопрос на любом другом шаге — дефект (VIOLATION). Вердикт: SMOKE PASS/FAIL.
Исполняется внутри контейнера энергии (локально); с хоста buran отказывает.

usage: buran analog

Переменные: SMOKE_API, SMOKE_STEPS (дефолт refine,resolve,review,test),
SMOKE_TIMEOUT_MS, SMOKE_KEEP=1 (сохранить временный репозиторий),
SMOKE_CREATE_MR=1 (диагностический режим, не критерий PASS).

Примеры:
  buran analog
  SMOKE_STEPS=refine,resolve buran analog`);
  process.exit(0);
}

const BASE = process.env.SMOKE_API ?? 'http://localhost:8080/buran/api/v1';
const STEPS = (process.env.SMOKE_STEPS ?? 'refine,resolve,review,test').split(',');
const DEADLINE_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 45 * 60 * 1000);
const KEEP = process.env.SMOKE_KEEP === '1';

const api = async (path, init) => {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  try {
    return { ok: res.ok, code: res.status, body: JSON.parse(text) };
  } catch {
    return { ok: res.ok, code: res.status, body: text };
  }
};

const post = (path, body) =>
  api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'buran-smoke-repo-'));
  writeFileSync(
    join(dir, 'calc.js'),
    'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n',
  );
  writeFileSync(
    join(dir, 'calc.test.js'),
    "const { add } = require('./calc');\nif (add(2, 3) !== 5) throw new Error('add broken');\nconsole.log('ok');\n",
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'buran-smoke-calc',
      version: '1.0.0',
      private: true,
      scripts: { test: 'node calc.test.js' },
    }),
  );
  writeFileSync(
    join(dir, 'AGENTS.md'),
    '# Rules\n- JavaScript, 2 spaces, single quotes, no comments in code.\n- Run `npm test` to verify.\n',
  );
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'smoke@example.com');
  git(dir, 'config', 'user.name', 'smoke');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'initial');
  return dir;
}

const started = Date.now();
const log = (m) => console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${m}`);

function preflight() {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const problems = [];
  for (const name of ['index.ts', 'agents.ts']) {
    const source = join(repoRoot, 'pi', 'extensions', 'subagent', name);
    const installed = join(agentDir, 'extensions', 'subagent', name);
    let same = false;
    try {
      same = readFileSync(installed, 'utf8') === readFileSync(source, 'utf8');
    } catch {
      same = false;
    }
    if (!same) problems.push(`${installed} differs from ${source}`);
  }
  if (problems.length > 0) {
    console.error('PREFLIGHT FAIL: the installed subagent extension is not the repo one.');
    for (const p of problems) console.error(`  ${p}`);
    console.error('A step agent would run stale code. Link it:');
    console.error(`  ln -sf ${join(repoRoot, 'pi/extensions/subagent/index.ts')} ${join(agentDir, 'extensions/subagent/index.ts')}`);
    console.error(`  ln -sf ${join(repoRoot, 'pi/extensions/subagent/agents.ts')} ${join(agentDir, 'extensions/subagent/agents.ts')}`);
    process.exit(1);
  }
  log('preflight: installed subagent extension matches the repo');
}

preflight();

const repo = fixture();
const created = await post('/issues', {
  title: `SMOKE-${Date.now()}: add subtract to calc`,
  additional_context:
    'In calc.js add a subtract(a, b) function returning a - b, export it alongside add, ' +
    'and extend calc.test.js so `npm test` checks subtract(7, 2) === 5 and still checks add. ' +
    'Do not change add. Verify with npm test. The requirement is complete: no questions are needed.',
  repositories: [
    {
      repository_url: `file://${repo}`,
      base_branch: 'main',
      create_mr: process.env.SMOKE_CREATE_MR === '1',
      dev_server: false,
      bootstrap_enabled: false,
    },
  ],
  pipeline_steps: STEPS,
  desired_result: 'md',
});

if (!created.ok) {
  console.error(`cannot create issue: ${created.code} ${JSON.stringify(created.body)}`);
  rmSync(repo, { recursive: true, force: true });
  process.exit(1);
}

const issueId = created.body.id;
log(`issue ${issueId} steps=${STEPS.join(',')}`);

const answered = new Set();
const violations = [];
const seen = new Map();
let iterationId = null;
let status = 'pending';

while (Date.now() - started < DEADLINE_MS) {
  const issue = await api(`/issues/${issueId}`);
  status = issue.body?.status ?? status;

  const iters = await api(`/issues/${issueId}/iterations`);
  const list = Array.isArray(iters.body) ? iters.body : iters.body?.iterations ?? [];
  if (list.length > 0) iterationId = list[list.length - 1].id;

  if (iterationId) {
    const runs = await api(`/iterations/${iterationId}/step-runs`);
    const rows = Array.isArray(runs.body) ? runs.body : runs.body?.step_runs ?? [];
    for (const r of rows) {
      const key = `${r.step}#${r.attempt}`;
      if (seen.get(key) !== r.status) {
        seen.set(key, r.status);
        log(`${key} → ${r.status}`);
      }
      let events = r.events;
      if (typeof events === 'string') {
        try {
          events = JSON.parse(events);
        } catch {
          events = [];
        }
      }
      for (const e of Array.isArray(events) ? events : []) {
        if (e?.type !== 'question' || answered.has(e.id)) continue;
        answered.add(e.id);
        if (r.step !== 'refine') {
          violations.push(`${key}: ${e.title ?? ''} ${e.message ?? ''}`.slice(0, 300));
          log(`VIOLATION question on ${key}`);
          await post(`/iterations/${iterationId}/ui-response`, {
            id: e.id,
            confirmed: true,
            value: 'yes',
          });
          continue;
        }
        const opts = Array.isArray(e.options) ? e.options : [];
        const value = opts[0] ?? 'Proceed with the simplest option that satisfies the requirement.';
        log(`refine asks (${e.method}) → answering`);
        await post(`/iterations/${iterationId}/ui-response`, {
          id: e.id,
          value: String(value),
          confirmed: true,
        });
      }
    }
  }

  if (['done', 'completed', 'failed', 'iteration_failed', 'needs_input', 'cancelled', 'aborted'].includes(status)) {
    break;
  }
  await new Promise((r) => setTimeout(r, 5000));
}

const runs = iterationId ? await api(`/iterations/${iterationId}/step-runs`) : { body: [] };
const rows = Array.isArray(runs.body) ? runs.body : runs.body?.step_runs ?? [];
const failed = rows.filter((r) => r.status === 'failed');

console.log('\n=== VERDICT ===');
console.log(`issue status: ${status}`);
for (const r of rows) console.log(`${r.step}#${r.attempt}: ${r.status}`);
console.log(`questions outside refine: ${violations.length}`);
for (const v of violations) console.log(`  ! ${v}`);
console.log(`failed runs: ${failed.length}`);

const pass =
  violations.length === 0 &&
  failed.length === 0 &&
  status === 'completed' &&
  STEPS.every((s) => rows.some((r) => r.step === s && r.status === 'success'));

console.log(pass ? 'SMOKE PASS' : 'SMOKE FAIL');
console.log(`workspace: ${process.env.SMOKE_WORKSPACE_ROOT ?? '<workspaceRoot>'}/${issueId}`);

if (!KEEP) rmSync(repo, { recursive: true, force: true });
process.exit(pass ? 0 : 1);