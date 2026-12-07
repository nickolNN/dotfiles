import { SESSION_STALE_MS } from '@issue-resolver/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimWorkspacePrepare,
  isWorkspacePreparing,
  releaseWorkspacePrepare,
  touchWorkspacePrepare,
} from '../src/workflow/prepare-claim';

const T0 = Date.parse('2026-12-07T12:00:00.000Z');
const ISSUE = 'issue-claim-1';

afterEach(() => {
  releaseWorkspacePrepare(ISSUE);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function frozenClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
}

describe('prepare claim', () => {
  it('claim взят и снят вместе с прогоном', () => {
    frozenClock();
    expect(isWorkspacePreparing(ISSUE)).toBe(false);

    const release = claimWorkspacePrepare(ISSUE);

    expect(isWorkspacePreparing(ISSUE)).toBe(true);
    release();
    expect(isWorkspacePreparing(ISSUE)).toBe(false);
  });

  it('прогресс отодвигает дедлайн', () => {
    frozenClock();
    claimWorkspacePrepare(ISSUE);

    vi.setSystemTime(T0 + SESSION_STALE_MS - 1_000);
    touchWorkspacePrepare(ISSUE);
    vi.setSystemTime(T0 + 2 * SESSION_STALE_MS - 2_000);

    expect(isWorkspacePreparing(ISSUE)).toBe(true);
  });

  it('молчание дольше окна снимает блокировку сама', () => {
    frozenClock();
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    claimWorkspacePrepare(ISSUE);

    vi.setSystemTime(T0 + SESSION_STALE_MS + 1);

    expect(isWorkspacePreparing(ISSUE)).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      'prepare claim expired: no workspace progress within the stale window',
      expect.objectContaining({ issueId: ISSUE, staleMs: SESSION_STALE_MS }),
    );
    expect(isWorkspacePreparing(ISSUE)).toBe(false);
  });

  it('touch чужого выпуска не создаёт блокировки', () => {
    frozenClock();
    touchWorkspacePrepare(ISSUE);
    expect(isWorkspacePreparing(ISSUE)).toBe(false);
  });

  it('снятие одного выпуска не трогает чужой', () => {
    frozenClock();
    const other = 'issue-claim-2';
    const release = claimWorkspacePrepare(other);
    claimWorkspacePrepare(ISSUE);

    release();

    expect(isWorkspacePreparing(other)).toBe(false);
    expect(isWorkspacePreparing(ISSUE)).toBe(true);
    releaseWorkspacePrepare(ISSUE);
  });
});
