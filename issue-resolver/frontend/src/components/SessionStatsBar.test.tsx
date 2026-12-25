import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { PiLiveEvent, SessionStats } from '@issue-resolver/shared';
import { piText, piUsage } from '../test/pi-fixtures';
import SessionStatsBar from './SessionStatsBar';

function makeStats(overrides: Partial<SessionStats> = {}): SessionStats {
  return {
    userMessages: 1,
    assistantMessages: 2,
    toolCalls: 3,
    toolResults: 3,
    totalMessages: 6,
    tokens: { input: 100_000, output: 5_000, cacheRead: 0, cacheWrite: 0, total: 105_000 },
    cost: 0.0123,
    contextUsage: { tokens: 42_000, contextWindow: 200_000, percent: 21 },
    ...overrides,
  };
}

function usageEvent(total: number): PiLiveEvent {
  return {
    type: 'message_update',
    usage: piUsage({ input: total, totalTokens: total }),
    assistantMessageEvent: { type: 'start' },
  };
}

function tokenIn(bar: HTMLElement): HTMLElement {
  return within(bar).getByTestId('session-token-in');
}

function tokenOut(bar: HTMLElement): HTMLElement {
  return within(bar).getByTestId('session-token-out');
}

afterEach(() => {
  cleanup();
});

describe('SessionStatsBar', () => {
  it('рендерит строку «CTX · ↑ · ↓ · кеш» из prop stats', () => {
    render(<SessionStatsBar events={[]} stats={makeStats()} />);

    const bar = screen.getByTestId('session-stats');
    expect(bar).toHaveTextContent('CTX 21%');
    expect(tokenIn(bar)).toHaveTextContent('100k');
    expect(tokenOut(bar)).toHaveTextContent('5k');
    expect(within(bar).getByTestId('session-token-cache')).toHaveTextContent('0');
    expect(bar).not.toHaveTextContent('$');
  });

  it('input/output — inline-SVG стрелки ↑/↓ с currentColor', () => {
    render(<SessionStatsBar events={[]} stats={makeStats()} />);

    const bar = screen.getByTestId('session-stats');
    for (const token of [tokenIn(bar), tokenOut(bar)]) {
      const svg = token.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveAttribute('stroke', 'currentColor');
    }
  });

  it('живое usage без stats даёт строку с отправлено/получено/кеш', () => {
    render(<SessionStatsBar events={[usageEvent(1500)]} />);

    const bar = screen.getByTestId('session-stats');
    expect(tokenIn(bar)).toHaveTextContent('1.5k');
    expect(tokenOut(bar)).toHaveTextContent('0');
    expect(within(bar).getByTestId('session-token-cache')).toHaveTextContent('0');
    expect(bar).not.toHaveTextContent('CTX');
    expect(bar).not.toHaveTextContent('$');
  });

  it('кеш = cacheRead + cacheWrite', () => {
    render(
      <SessionStatsBar
        events={[]}
        stats={makeStats({
          tokens: {
            input: 10_000,
            output: 1_000,
            cacheRead: 2_000,
            cacheWrite: 1_000,
            total: 14_000,
          },
        })}
      />,
    );

    const bar = screen.getByTestId('session-stats');
    expect(tokenIn(bar)).toHaveTextContent('10k');
    expect(tokenOut(bar)).toHaveTextContent('1k');
    expect(within(bar).getByTestId('session-token-cache')).toHaveTextContent('3k');
  });

  it('без данных не рендерит строку', () => {
    render(<SessionStatsBar events={[piText('готово')]} />);

    expect(screen.queryByTestId('session-stats')).toBeNull();
  });

  it('model: показывает модель перед «CTX»', () => {
    render(<SessionStatsBar events={[]} stats={makeStats({ model: 'Claude Sonnet 4' })} />);

    const bar = screen.getByTestId('session-stats');
    expect(bar).toHaveTextContent('Claude Sonnet 4');
    expect(bar).toHaveTextContent('CTX 21%');
    expect(bar.textContent!.indexOf('Claude Sonnet 4')).toBeLessThan(
      bar.textContent!.indexOf('CTX'),
    );
  });

  it('model без contextUsage: «{model} · ↑ · ↓ · кеш» без «CTX»', () => {
    render(
      <SessionStatsBar
        events={[]}
        stats={makeStats({ model: 'Claude Sonnet 4', contextUsage: null })}
      />,
    );

    const bar = screen.getByTestId('session-stats');
    expect(bar).toHaveTextContent('Claude Sonnet 4');
    expect(bar).not.toHaveTextContent('CTX');
    expect(tokenIn(bar)).toHaveTextContent('100k');
    expect(tokenOut(bar)).toHaveTextContent('5k');
  });

  it('без model не показывает метку модели (формат неизменён)', () => {
    render(<SessionStatsBar events={[]} stats={makeStats()} />);

    const bar = screen.getByTestId('session-stats');
    expect(bar).not.toHaveTextContent('Claude Sonnet 4');
    expect(bar).toHaveTextContent('CTX 21%');
    expect(tokenIn(bar)).toHaveTextContent('100k');
  });

  it('прокидывает className обёртке', () => {
    render(<SessionStatsBar events={[]} stats={makeStats()} className="pinned-footer" />);

    expect(screen.getByTestId('session-stats')).toHaveClass('session-stats', 'pinned-footer');
  });

  it('usage + stats.avgTokensPerSecond рендерит только среднюю', () => {
    render(
      <SessionStatsBar
        events={[usageEvent(1500)]}
        stats={makeStats({ avgTokensPerSecond: 42.4 })}
      />,
    );

    const bar = screen.getByTestId('session-stats');
    expect(within(bar).getByTestId('session-speed')).toHaveTextContent('avg 42 t/s');
    expect(tokenIn(bar)).toHaveTextContent('1.5k');
  });

  it('live-usage без speed не рендерит сегмент скорости', () => {
    render(<SessionStatsBar events={[usageEvent(1500)]} />);

    expect(
      within(screen.getByTestId('session-stats')).queryByTestId('session-speed'),
    ).toBeNull();
  });

  it('stats без avgTokensPerSecond не рендерит сегмент скорости', () => {
    render(<SessionStatsBar events={[]} stats={makeStats()} />);

    expect(
      within(screen.getByTestId('session-stats')).queryByTestId('session-speed'),
    ).toBeNull();
  });

  it('stats с avgTokensPerSecond рендерит только среднюю', () => {
    render(<SessionStatsBar events={[]} stats={makeStats({ avgTokensPerSecond: 42.6 })} />);

    const speed = within(screen.getByTestId('session-stats')).getByTestId('session-speed');
    expect(speed).toHaveTextContent('avg 43 t/s');
    expect(speed).not.toHaveTextContent('t/s ·');
  });

  it('статусы расширения рендерятся в футере рядом со скоростью', () => {
    render(
      <SessionStatsBar
        events={[]}
        stats={makeStats({ avgTokensPerSecond: 42.6 })}
        statuses={[{ key: 'tokenSpeed', text: '42.0 tok/s' }]}
      />,
    );

    const bar = screen.getByTestId('session-stats');
    expect(within(bar).getByTestId('session-speed')).toHaveTextContent('avg 43 t/s');
    expect(within(bar).getByTestId('session-status-tokenSpeed')).toHaveTextContent('42.0 t/s');
  });

  it('моментальная скорость сохраняет цвет плагина, без «TPS:» и иконки', () => {
    render(
      <SessionStatsBar
        events={[]}
        stats={makeStats({ avgTokensPerSecond: 42.6 })}
        statuses={[
          {
            key: 'tokenSpeed',
            text: '\x1b[2m⚡ TPS:\x1b[22;39m \x1b[38;2;0;255;65m50.3 tok/s\x1b[0m\u200b',
          },
        ]}
      />,
    );

    const status = screen.getByTestId('session-status-tokenSpeed');
    expect(status).toHaveTextContent('50.3 t/s');
    expect(status.textContent).not.toContain('TPS:');
    expect(status.textContent).not.toContain('⚡');
    expect(status.querySelector('span')).toHaveStyle({ color: 'rgb(0, 255, 65)' });
  });

  it('статусы рендерятся даже без usage/stats-данных', () => {
    render(<SessionStatsBar events={[]} statuses={[{ key: 'tokenSpeed', text: '--' }]} />);

    const bar = screen.getByTestId('session-stats');
    expect(within(bar).getByTestId('session-status-tokenSpeed')).toHaveTextContent('--');
    expect(within(bar).queryByTestId('session-speed')).toBeNull();
  });
});
