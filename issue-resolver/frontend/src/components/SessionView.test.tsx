import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { PiLiveEvent, SessionStats } from '@issue-resolver/shared';
import {
  piQuestion,
  piText,
  piThinking,
  piToolResult,
  piToolUse,
  piUsage,
} from '../test/pi-fixtures';
import SessionView from './SessionView';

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

describe('SessionView — pi-native сессия', () => {
  it('пустой список показывает заглушку', () => {
    render(<SessionView events={[]} />);

    expect(screen.getByTestId('session-view-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('session-view')).toBeNull();
  });

  it('assistant text рендерится как markdown', () => {
    render(<SessionView events={[piText('обычный **жирный** текст')]} />);

    const text = screen.getByTestId('session-text');
    expect(within(text).getByText('жирный').tagName).toBe('STRONG');
    expect(within(text).getByText(/обычный/)).toBeInTheDocument();
  });

  it('tool_execution_start: заголовок показывает команду, клик раскрывает сырой текст', () => {
    render(
      <SessionView
        events={[piToolUse('call-1', 'bash', { command: 'ls -la', cwd: '/tmp' })]}
      />,
    );

    const block = screen.getByTestId('tool-use-bash');
    expect(within(block).getByText('bash')).toBeInTheDocument();
    expect(within(block).getByText('ls -la')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-use-args-bash')).toBeNull();

    fireEvent.click(within(block).getByRole('button'));

    const args = screen.getByTestId('tool-use-args-bash');
    expect(args).toHaveTextContent('ls -la');
    expect(args).not.toHaveTextContent('"command"');
  });

  it('tool_execution_end: свёрнут, клик раскрывает result, успех без красного акцента', () => {
    render(
      <SessionView
        events={[piToolResult('call-1', 'bash', 'file-a\nfile-b', false, 12)]}
      />,
    );

    const block = screen.getByTestId('tool-result-bash');
    expect(block).toHaveAttribute('data-error', 'false');
    expect(block.className).not.toContain('session-tool--error');
    expect(within(block).getByText('file-a')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-result-text-bash')).toBeNull();

    fireEvent.click(within(block).getByRole('button'));

    expect(screen.getByTestId('tool-result-text-bash')).toHaveTextContent('file-a');
    expect(within(block).getByText('12ms')).toBeInTheDocument();
  });

  it('tool_execution_end: при isError — красный акцент и бейдж error', () => {
    render(
      <SessionView
        events={[piToolResult('call-2', 'read', 'ENOENT: no such file', true)]}
      />,
    );

    const block = screen.getByTestId('tool-result-read');
    expect(block).toHaveAttribute('data-error', 'true');
    expect(block.className).toContain('session-tool--error');
    expect(within(block).getByText('error')).toBeInTheDocument();

    fireEvent.click(within(block).getByRole('button'));
    expect(screen.getByTestId('tool-result-text-read')).toHaveTextContent(
      'ENOENT: no such file',
    );
  });

  it('thinking: свёрнут по умолчанию, клик раскрывает текст размышления', () => {
    render(<SessionView events={[piThinking('надо проверить кэш')]} />);

    const block = screen.getByTestId('session-thinking');
    expect(within(block).getByText('thinking')).toBeInTheDocument();
    expect(block).toHaveTextContent('надо проверить кэш');
    expect(screen.queryByTestId('session-thinking-text')).toBeNull();

    fireEvent.click(within(block).getByRole('button'));

    expect(screen.getByTestId('session-thinking-text')).toHaveTextContent(
      'надо проверить кэш',
    );
  });

  it('extension_ui_request select: блок «вопрос» с title/method/options', () => {
    render(
      <SessionView
        events={[
          piText('перед вопросом'),
          piQuestion('q-1', 'select', 'Какой подход выбрать?', {
            message: 'Нужно уточнение',
            options: ['вариант-a', 'вариант-b'],
          }),
        ]}
      />,
    );

    expect(screen.getByTestId('session-text')).toHaveTextContent('перед вопросом');

    const block = screen.getByTestId('session-question');
    expect(within(block).getByTestId('session-question-title')).toHaveTextContent(
      'Какой подход выбрать?',
    );
    expect(within(block).getByText('select')).toBeInTheDocument();
    expect(within(block).getByText('Нужно уточнение')).toBeInTheDocument();
    expect(within(block).getByTestId('session-question-options')).toHaveTextContent(
      'вариант-a / вариант-b',
    );
    expect(within(block).queryByTestId('session-question-answer')).toBeNull();
    const optionSpans = within(block).getAllByTestId('session-question-option');
    expect(optionSpans).toHaveLength(2);
    expect(optionSpans.map((o) => o.dataset.selected)).toEqual(['false', 'false']);
  });

  it('question + question_answered: выбранная опция подсвечена и показан «Ответ:»', () => {
    render(
      <SessionView
        events={[
          piQuestion('q-1', 'select', 'Какой подход выбрать?', {
            options: ['вариант-a', 'вариант-b'],
          }),
          { type: 'question_answered', questionId: 'q-1', answer: 'вариант-b' },
        ]}
      />,
    );

    const block = screen.getByTestId('session-question');
    expect(screen.getAllByTestId('session-question')).toHaveLength(1);
    expect(within(block).getByTestId('session-question-answer')).toHaveTextContent(
      'Ответ: вариант-b',
    );

    const options = within(block).getAllByTestId('session-question-option');
    expect(options.map((o) => o.dataset.selected)).toEqual(['false', 'true']);
    expect(options[1].className).toContain('font-bold');
    expect(options[0].className).not.toContain('font-bold');
  });

  it('question_answered с введённым текстом: строка «Ответ:» без подсветки опций', () => {
    render(
      <SessionView
        events={[
          piQuestion('q-2', 'input', 'Свой вариант?', {
            options: ['вариант-a', 'вариант-b'],
          }),
          { type: 'question_answered', questionId: 'q-2', answer: 'свой текст' },
        ]}
      />,
    );

    const block = screen.getByTestId('session-question');
    expect(within(block).getByTestId('session-question-answer')).toHaveTextContent(
      'Ответ: свой текст',
    );

    const options = within(block).getAllByTestId('session-question-option');
    expect(options.map((o) => o.dataset.selected)).toEqual(['false', 'false']);
    expect(options.every((o) => !o.className.includes('font-bold'))).toBe(true);
  });

  it('футер не рендерится при stats = null и нулевом usage', () => {
    render(<SessionView events={[piText('готово')]} stats={null} />);

    expect(screen.queryByTestId('session-stats')).toBeNull();
  });

  it('showFooter=false скрывает встроенный футер', () => {
    render(
      <SessionView events={[piText('готово')]} stats={makeStats()} showFooter={false} />,
    );

    expect(screen.getByTestId('session-text')).toBeInTheDocument();
    expect(screen.queryByTestId('session-stats')).toBeNull();
  });

  it('stats: футер показывает контекст и разбивку токенов', () => {
    render(<SessionView events={[piText('готово')]} stats={makeStats()} />);

    const footer = screen.getByTestId('session-stats');
    expect(footer).toHaveTextContent('CTX 21%');
    expect(tokenIn(footer)).toHaveTextContent('100k');
    expect(tokenOut(footer)).toHaveTextContent('5k');
    expect(within(footer).getByTestId('session-token-cache')).toHaveTextContent('0');
    expect(footer).not.toHaveTextContent('$');
  });

  it('stats: футер показывает модель перед «Контекст»', () => {
    render(
      <SessionView
        events={[piText('готово')]}
        stats={makeStats({ model: 'Claude Sonnet 4' })}
      />,
    );

    const footer = screen.getByTestId('session-stats');
    expect(footer).toHaveTextContent('Claude Sonnet 4');
    expect(footer).toHaveTextContent('CTX 21%');
    expect(footer.textContent!.indexOf('Claude Sonnet 4')).toBeLessThan(
      footer.textContent!.indexOf('CTX'),
    );
  });

  it('stats: модель без contextUsage — без «Контекст»', () => {
    render(
      <SessionView
        events={[piText('готово')]}
        stats={makeStats({ model: 'Claude Sonnet 4', contextUsage: null })}
      />,
    );

    const footer = screen.getByTestId('session-stats');
    expect(footer).toHaveTextContent('Claude Sonnet 4');
    expect(footer).not.toHaveTextContent('CTX');
    expect(tokenIn(footer)).toHaveTextContent('100k');
    expect(tokenOut(footer)).toHaveTextContent('5k');
  });

  it('usage + stats: модель берётся из stats, токены — из живого usage', () => {
    render(
      <SessionView
        events={[usageEvent(1200)]}
        stats={makeStats({ model: 'Claude Sonnet 4' })}
      />,
    );

    const footer = screen.getByTestId('session-stats');
    expect(footer).toHaveTextContent('Claude Sonnet 4');
    expect(footer).toHaveTextContent('CTX 21%');
    expect(tokenIn(footer)).toHaveTextContent('1.2k');
  });

  it('usage: живой футер с разбивкой токенов без stats', () => {
    render(<SessionView events={[piText('работаю'), usageEvent(1500)]} />);

    const footer = screen.getByTestId('session-stats');
    expect(tokenIn(footer)).toHaveTextContent('1.5k');
    expect(tokenOut(footer)).toHaveTextContent('0');
    expect(within(footer).getByTestId('session-token-cache')).toHaveTextContent('0');
    expect(footer).not.toHaveTextContent('CTX');
  });

  it('usage: живой футер виден даже при пустом списке событий', () => {
    render(<SessionView events={[usageEvent(1500)]} />);

    expect(screen.getByTestId('session-view-empty')).toBeInTheDocument();
    expect(tokenIn(screen.getByTestId('session-stats'))).toHaveTextContent('1.5k');
  });

  it('usage + stats: токены из живого, контекст% из stats', () => {
    render(<SessionView events={[usageEvent(1200)]} stats={makeStats()} />);

    const footer = screen.getByTestId('session-stats');
    expect(footer).toHaveTextContent('CTX 21%');
    expect(tokenIn(footer)).toHaveTextContent('1.2k');
    expect(tokenOut(footer)).toHaveTextContent('0');
  });

  it('message_end usage: финальный футер из usage ассистента', () => {
    render(
      <SessionView
        events={[
          piText('работаю', {
            usage: piUsage({ input: 30_000, output: 1_000, totalTokens: 31_000 }),
          }),
        ]}
      />,
    );

    const footer = screen.getByTestId('session-stats');
    expect(tokenIn(footer)).toHaveTextContent('30k');
    expect(tokenOut(footer)).toHaveTextContent('1k');
    expect(screen.getAllByTestId('session-text')).toHaveLength(1);
  });

  it('message_end usage приоритетнее prop stats', () => {
    render(
      <SessionView
        events={[
          piText('готово', {
            usage: piUsage({ input: 30_000, output: 1_000, totalTokens: 31_000 }),
          }),
        ]}
        stats={makeStats()}
      />,
    );

    const footer = screen.getByTestId('session-stats');
    expect(tokenIn(footer)).toHaveTextContent('30k');
    expect(tokenOut(footer)).toHaveTextContent('1k');
  });

  it('usage: выигрывает последнее из нескольких message_update', () => {
    render(<SessionView events={[usageEvent(100), usageEvent(900)]} />);

    const footer = screen.getByTestId('session-stats');
    expect(tokenIn(footer)).toHaveTextContent('900');
    expect(tokenOut(footer)).toHaveTextContent('0');
  });
});
