import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import AnsiText, { parseAnsi } from './AnsiText';
import SessionInfoBar from './SessionInfoBar';
import type { SessionInfo } from './types';

afterEach(() => {
  cleanup();
});

function infoWithStatus(text: string): SessionInfo {
  return {
    sessionName: null,
    thinkingLevel: null,
    queue: null,
    statuses: [{ key: 'tokenSpeed', text }],
    widgetsAbove: [],
    widgetsBelow: [],
    title: null,
    editorText: null,
  };
}

describe('parseAnsi', () => {
  it('оставляет текст без escape-кодов одним сегментом без стиля', () => {
    expect(parseAnsi('42.0 tok/s')).toEqual([
      { text: '42.0 tok/s', style: {} },
    ]);
  });

  it('разбирает truecolor и сброс', () => {
    const segments = parseAnsi('\x1b[38;2;255;68;68m12.3\x1b[0m tok/s');
    expect(segments).toEqual([
      { text: '12.3', style: { color: 'rgb(255, 68, 68)' } },
      { text: ' tok/s', style: {} },
    ]);
  });

  it('разбирает dim и комбинированный сброс 22;39', () => {
    const segments = parseAnsi('\x1b[38;2;0;255;65m\x1b[2mtps:\x1b[22;39m 5');
    expect(segments[0]).toEqual({
      text: 'tps:',
      style: { color: 'rgb(0, 255, 65)', opacity: 0.7 },
    });
    expect(segments[1]).toEqual({ text: ' 5', style: {} });
  });

  it('переводит 256-цветной куб в rgb', () => {
    expect(parseAnsi('\x1b[38;5;196mred\x1b[0m')[0].style.color).toBe(
      'rgb(255, 0, 0)',
    );
  });

  it('переводит 256-серую шкалу в rgb', () => {
    expect(parseAnsi('\x1b[38;5;240mgray\x1b[0m')[0].style.color).toBe(
      'rgb(88, 88, 88)',
    );
  });

  it('переводит базовые 16 цветов', () => {
    expect(parseAnsi('\x1b[38;5;9mred\x1b[0m')[0].style.color).toBe('#ff0000');
  });

  it('игнорирует неизвестный SGR, сохраняя текст', () => {
    expect(parseAnsi('\x1b[7mtext\x1b[0m')).toEqual([
      { text: 'text', style: {} },
    ]);
  });

  it('пустой escape считается сбросом', () => {
    expect(parseAnsi('\x1b[38;2;1;2;3ma\x1b[mb')).toEqual([
      { text: 'a', style: { color: 'rgb(1, 2, 3)' } },
      { text: 'b', style: {} },
    ]);
  });

  it('не включает dim при обрезанном truecolor', () => {
    expect(parseAnsi('\x1b[38;2;255mtext\x1b[0m')).toEqual([
      { text: 'text', style: {} },
    ]);
  });

  it('не включает dim при обрезанном 256-цвете', () => {
    expect(parseAnsi('\x1b[38;5mtext\x1b[0m')).toEqual([
      { text: 'text', style: {} },
    ]);
  });
});

describe('AnsiText', () => {
  it('рендерит цветной span вместо escape-кодов', () => {
    const { container } = render(
      <AnsiText text={'\x1b[38;2;255;0;0m42 tok/s\x1b[0m'} />,
    );
    const span = container.querySelector('span');
    expect(span).toHaveStyle({ color: 'rgb(255, 0, 0)' });
    expect(container).toHaveTextContent('42 tok/s');
    expect(container.textContent).not.toContain('\x1b');
  });
});

describe('SessionInfoBar с ANSI-статусом', () => {
  it('показывает статус плагина цветом, а не escape-кодами', () => {
    render(
      <SessionInfoBar
        info={infoWithStatus('\x1b[38;2;0;255;65m42.0 tok/s\x1b[0m')}
      />,
    );
    const status = screen.getByTestId('session-status-tokenSpeed');
    expect(status).toHaveTextContent('tokenSpeed: 42.0 tok/s');
    expect(status.querySelector('span')).toHaveStyle({
      color: 'rgb(0, 255, 65)',
    });
    expect(status.textContent).not.toContain('\x1b');
  });
});
