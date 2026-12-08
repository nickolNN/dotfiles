import { afterEach, describe, expect, it, vi } from 'vitest';
import { StepRunStatus, SyntheticDevopsContext } from '@issue-resolver/shared';
import { getDevopsStatus } from './devops';

const AT = '2026-12-04T07:04:31.000Z';

function stubStatusBody(body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      ({
        ok: true,
        status: 200,
        json: async () => body,
      }) as Response,
    ),
  );
}

function noticeOf(notice: Record<string, unknown>): unknown {
  return {
    status: 'idle',
    notice: {
      context: SyntheticDevopsContext.repos_edited,
      feedback: 'DevOps отложен: идёт ручной прогон',
      at: AT,
      ...notice,
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getDevopsStatus — маркер DevOps', () => {
  it('skipped читается как skipped', async () => {
    stubStatusBody(noticeOf({ status: StepRunStatus.skipped }));

    const status = await getDevopsStatus('issue-1');

    expect(status.notice?.status).toBe(StepRunStatus.skipped);
    expect(status.notice?.feedback).toBe('DevOps отложен: идёт ручной прогон');
  });

  it('failed остаётся failed', async () => {
    stubStatusBody(noticeOf({ status: StepRunStatus.failed }));

    const status = await getDevopsStatus('issue-1');

    expect(status.notice?.status).toBe(StepRunStatus.failed);
  });

  it('неизвестный статус маркера сужается до отказа', async () => {
    stubStatusBody(noticeOf({ status: 'deferred_by_manual_run' }));

    const status = await getDevopsStatus('issue-1');

    expect(status.notice?.status).toBe(StepRunStatus.failed);
    expect(status.notice?.feedback).toBe('DevOps отложен: идёт ручной прогон');
  });

  it('маркер старого бэкенда без статуса читается как отказ', async () => {
    stubStatusBody(noticeOf({ status: undefined }));

    const status = await getDevopsStatus('issue-1');

    expect(status.notice?.status).toBe(StepRunStatus.failed);
  });

  it('статус прогона доходит даже если маркер отброшен', async () => {
    stubStatusBody({
      status: 'running',
      runId: 'run-1',
      notice: { context: 'workspace_cleanup', feedback: 'x', at: AT },
    });

    const status = await getDevopsStatus('issue-1');

    expect(status.status).toBe('running');
    expect(status.runId).toBe('run-1');
    expect(status.notice).toBeUndefined();
  });

  it('маркер не-объект отбрасывается', async () => {
    stubStatusBody({ status: 'idle', notice: 'git clone упал' });

    const status = await getDevopsStatus('issue-1');

    expect(status.notice).toBeUndefined();
  });

  it('маркер без причины отбрасывается', async () => {
    stubStatusBody(noticeOf({ feedback: undefined, status: 'skipped' }));

    const status = await getDevopsStatus('issue-1');

    expect(status.notice).toBeUndefined();
  });

  it('ответ без маркера не получает ключ notice', async () => {
    stubStatusBody({ status: 'idle' });

    const status = await getDevopsStatus('issue-1');

    expect(Object.hasOwn(status, 'notice')).toBe(false);
  });
});
