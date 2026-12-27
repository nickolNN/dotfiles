import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { PiLiveEvent } from '@issue-resolver/shared';
import { piText } from '../test/pi-fixtures';
import LiveSessionCard from './LiveSessionCard';

const EVENTS: PiLiveEvent[] = [piText('Привет')];
const STARTED_AT = '2026-12-17T15:00:00.000Z';

afterEach(cleanup);

describe('LiveSessionCard', () => {
  it('рендерит сессию с футером статистики и обёрткой по testid', () => {
    render(
      <LiveSessionCard
        events={EVENTS}
        stats={null}
        running
        startedAt={STARTED_AT}
        sessionTestId="live-session"
      />,
    );

    expect(screen.getByTestId('live-session')).toBeInTheDocument();
    expect(screen.getByTestId('session-stats')).toBeInTheDocument();
    expect(screen.getByText('Привет')).toBeInTheDocument();
  });

  it('рабочий индикатор только в футере, не в скролле', () => {
    render(
      <LiveSessionCard
        events={EVENTS}
        stats={null}
        running
        startedAt={STARTED_AT}
      />,
    );

    expect(screen.getAllByTestId('session-working')).toHaveLength(1);
    expect(
      screen.getByTestId('session-stats').contains(
        screen.getByTestId('session-working'),
      ),
    ).toBe(true);
  });

  it('без sessionTestId обёртки нет', () => {
    render(
      <LiveSessionCard events={EVENTS} stats={null} running={false} />,
    );

    expect(screen.queryByTestId('live-session')).toBeNull();
    expect(screen.getByText('Привет')).toBeInTheDocument();
  });

  it('пустая сессия показывает переданное emptyMessage', () => {
    render(
      <LiveSessionCard
        events={[]}
        stats={null}
        running={false}
        emptyMessage="Агент ещё молчит"
      />,
    );

    expect(screen.getByText('Агент ещё молчит')).toBeInTheDocument();
  });
});