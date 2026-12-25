import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { PiLiveEvent } from '@issue-resolver/shared';
import {
  piBash,
  piCompactionEnd,
  piCompactionStart,
  piExtensionError,
  piMessageStart,
  piNotice,
  piQuestion,
  piQueue,
  piRetryEnd,
  piRetryStart,
  piStatus,
  piText,
  piTextDelta,
  piThinking,
  piThinkingDelta,
  piToolResult,
  piToolUpdate,
  piToolUse,
} from '../test/pi-fixtures';
import SessionView from './SessionView';

function summarizationScheduled(extra: Record<string, unknown> = {}): PiLiveEvent {
  return {
    type: 'summarization_retry_scheduled',
    attempt: 1,
    maxAttempts: 3,
    delayMs: 800,
    errorMessage: 'terminated',
    ...extra,
  };
}

function summarizationAttempt(source: string, reason?: string): PiLiveEvent {
  return {
    type: 'summarization_retry_attempt_start',
    source,
    ...(reason === undefined ? {} : { reason }),
  };
}

const summarizationFinished: PiLiveEvent = { type: 'summarization_retry_finished' };

function widget(key: string, lines: string[] | undefined, placement: string): PiLiveEvent {
  return {
    type: 'extension_ui_request',
    id: `w-${key}`,
    method: 'setWidget',
    widgetKey: key,
    widgetLines: lines,
    widgetPlacement: placement,
  };
}

afterEach(() => {
  cleanup();
  document.title = '';
});

describe('SessionView — pi-native события полного паритета', () => {
  it('tool_execution_update мёржится в tool_use по toolCallId, отдельной карточки нет', () => {
    render(
      <SessionView
        events={[
          piToolUse('call-1', 'bash', { command: 'ls' }),
          piToolUse('call-2', 'read', { path: '/tmp/a' }),
          piToolUpdate('call-2', 'read', 'частичный вывод чтения'),
        ]}
      />,
    );

    expect(screen.getByTestId('tool-use-bash')).toBeInTheDocument();
    expect(screen.getByTestId('tool-use-read')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-partial-bash')).toBeNull();
    expect(screen.getByTestId('tool-partial-read')).toHaveTextContent(
      'частичный вывод чтения',
    );
  });

  it('compaction_start/end → инлайн-баннер с summary и токенами', () => {
    render(
      <SessionView
        events={[
          piCompactionStart('threshold'),
          piCompactionEnd('сжали историю', {
            result: {
              summary: 'сжали историю',
              firstKeptEntryId: 'x',
              tokensBefore: 120_000,
              estimatedTokensAfter: 40_000,
            },
          }),
        ]}
      />,
    );

    const banners = screen.getAllByTestId('session-compaction');
    expect(banners).toHaveLength(2);
    expect(banners[0]).toHaveAttribute('data-state', 'start');
    expect(banners[0]).toHaveTextContent('порог');
    expect(banners[1]).toHaveAttribute('data-state', 'end');
    expect(screen.getByTestId('session-compaction-summary')).toHaveTextContent(
      'сжали историю',
    );
    expect(banners[1]).toHaveTextContent('120.0k');
    expect(banners[1]).toHaveTextContent('40.0k');
  });

  it('compaction_end: aborted/errorMessage отражаются в баннере', () => {
    render(
      <SessionView
        events={[
          {
            type: 'compaction_end',
            reason: 'overflow',
            aborted: true,
            willRetry: false,
            errorMessage: 'boom',
          },
        ]}
      />,
    );

    const banner = screen.getByTestId('session-compaction');
    expect(banner).toHaveTextContent('отменена');
    expect(banner).toHaveTextContent('boom');
  });

  it('auto_retry_start/end → инлайн-уведомление с попыткой и итогом', () => {
    render(
      <SessionView
        events={[
          piRetryStart({ attempt: 2, maxAttempts: 5, delayMs: 1500, errorMessage: 'rate limited' }),
          piRetryEnd(false, { attempt: 2, finalError: 'gave up' }),
        ]}
      />,
    );

    const notices = screen.getAllByTestId('session-retry');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toHaveAttribute('data-state', 'start');
    expect(notices[0]).toHaveTextContent('попытка 2/5');
    expect(notices[0]).toHaveTextContent('1500ms');
    expect(notices[0]).toHaveTextContent('rate limited');
    expect(notices[1]).toHaveAttribute('data-success', 'false');
    expect(notices[1]).toHaveTextContent('gave up');
  });

  it('summarization_retry_attempt_start показывает source и reason', () => {
    render(
      <SessionView events={[summarizationAttempt('compaction', 'overflow')]} />,
    );

    const notice = screen.getByTestId('session-retry');
    expect(notice).toHaveTextContent('суммаризация');
    expect(notice).toHaveTextContent('компакция');
    expect(notice).toHaveTextContent('переполнение');
    expect(notice).not.toHaveTextContent('попытка');
  });

  it('scheduled + attempt_start суммаризации → одна строка с попыткой и причиной', () => {
    render(
      <SessionView
        events={[
          summarizationScheduled({ attempt: 2, maxAttempts: 3, delayMs: 1500, errorMessage: 'terminated' }),
          summarizationAttempt('compaction', 'threshold'),
          summarizationFinished,
        ]}
      />,
    );

    const notices = screen.getAllByTestId('session-retry');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toHaveTextContent('попытка 2/3');
    expect(notices[0]).toHaveTextContent('terminated');
    expect(notices[0]).toHaveTextContent('компакция');
    expect(notices[0]).toHaveTextContent('порог');
  });

  it('queue_update → чип с количеством и текстами в title', () => {
    render(
      <SessionView events={[piQueue(['стоп', 'ещё'], ['потом'])]} />,
    );

    const chip = screen.getByTestId('session-queue');
    expect(chip).toHaveTextContent('steer 2');
    expect(chip).toHaveTextContent('follow-up 1');
    expect(chip).toHaveAttribute('title', expect.stringContaining('стоп | ещё'));
    expect(chip).toHaveAttribute('title', expect.stringContaining('потом'));
  });

  it('session_info_changed и thinking_level_changed → чипы шапки', () => {
    render(
      <SessionView
        events={[
          { type: 'session_info_changed', name: 'Resolve #1' },
          { type: 'thinking_level_changed', level: 'high' },
        ]}
      />,
    );

    expect(screen.getByTestId('session-info')).toHaveTextContent('Resolve #1');
    expect(screen.getByTestId('session-thinking-level')).toHaveTextContent('high');
  });

  it('notify → баннер с цветом по level', () => {
    render(
      <SessionView
        events={[piNotice('осторожно', 'warning'), piNotice('плохо', 'error')]}
      />,
    );

    const notices = screen.getAllByTestId('session-notice');
    expect(notices[0]).toHaveAttribute('data-level', 'warning');
    expect(notices[1]).toHaveAttribute('data-level', 'error');
    expect(notices[1]).toHaveTextContent('плохо');
  });

  it('setStatus: строка по key, undefined снимает статус', () => {
    const { rerender } = render(
      <SessionView
        events={[piStatus('lint', 'running'), piStatus('docs', 'done')]}
      />,
    );

    expect(screen.getByTestId('session-status-lint')).toHaveTextContent('lint');
    expect(screen.getByTestId('session-status-docs')).toHaveTextContent('docs');

    rerender(
      <SessionView events={[piStatus('lint', 'running'), piStatus('lint', undefined)]} />,
    );

    expect(screen.queryByTestId('session-status-lint')).toBeNull();
  });

  it('setWidget → блок с placement above/below', () => {
    render(
      <SessionView
        events={[
          widget('a', ['верх'], 'aboveEditor'),
          widget('b', ['низ'], 'belowEditor'),
          piText('тело'),
        ]}
      />,
    );

    expect(screen.getByTestId('session-widget-a')).toHaveAttribute(
      'data-placement',
      'aboveEditor',
    );
    expect(screen.getByTestId('session-widget-b')).toHaveAttribute(
      'data-placement',
      'belowEditor',
    );
    expect(screen.getByTestId('session-widget-b')).toHaveTextContent('низ');
  });

  it('setTitle → document.title', () => {
    render(
      <SessionView
        events={[
          { type: 'extension_ui_request', id: 't', method: 'setTitle', title: 'pi: Resolve' },
        ]}
      />,
    );

    expect(document.title).toBe('pi: Resolve');
  });

  it('extension_error → error-баннер', () => {
    render(<SessionView events={[piExtensionError('extension crashed')]} />);

    const banner = screen.getByTestId('session-extension-error');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('extension crashed');
  });

  it('bash_execution_update: дельты складываются в один блок вывода', () => {
    render(<SessionView events={[piBash('line-1\n'), piBash('line-2\n')]} />);

    const block = screen.getByTestId('session-bash');
    expect(block).toHaveTextContent('line-1');
    expect(block).toHaveTextContent('line-2');
    expect(screen.queryByTestId('session-view')).toBeNull();
  });

  it('set_editor_text фильтруется из лога (не голубая строка)', () => {
    render(
      <SessionView
        events={[
          piText('видимый текст'),
          { type: 'extension_ui_request', id: 'e', method: 'set_editor_text', text: 'префилл для инпута' },
        ]}
      />,
    );

    expect(screen.getAllByTestId('session-text')).toHaveLength(1);
    expect(screen.queryByText('префилл для инпута')).toBeNull();
  });

  it('обвязка не ломается на пустом списке (chrome + заглушка)', () => {
    render(
      <SessionView events={[{ type: 'thinking_level_changed', level: 'low' }]} />,
    );

    expect(
      within(screen.getByTestId('session-info')).getByTestId('session-thinking-level'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('session-view-empty')).toBeInTheDocument();
  });

  it('tool_use status: waiting → running → done с длительностью', () => {
    render(
      <SessionView
        events={[
          piToolUse('c1', 'bash', { command: 'ls' }),
          piToolResult('c1', 'bash', 'ok', false, 42),
          piToolUse('c2', 'read', {}),
          piToolUpdate('c2', 'read', 'partial'),
          piToolUse('c3', 'grep', {}),
        ]}
      />,
    );

    expect(screen.getByTestId('tool-status-bash')).toHaveAttribute('data-status', 'done');
    expect(screen.getByTestId('tool-status-bash')).toHaveTextContent('42ms');
    expect(screen.getByTestId('tool-status-read')).toHaveAttribute('data-status', 'running');
    expect(screen.getByTestId('tool-status-grep')).toHaveAttribute('data-status', 'waiting');
  });

  it('thinking: последний блок помечен streaming и показывает live-лейбл', () => {
    render(<SessionView running events={[piThinking('первая\nвторая')]} />);

    const block = screen.getByTestId('session-thinking');
    expect(block).toHaveAttribute('data-streaming', 'true');
    fireEvent.click(within(block).getByRole('button'));
    expect(screen.getByTestId('session-thinking-live')).toBeInTheDocument();
  });

  it('thinking: не последний блок — не streaming', () => {
    render(<SessionView events={[piThinking('размышление'), piText('ответ')]} />);

    expect(screen.getByTestId('session-thinking')).toHaveAttribute('data-streaming', 'false');
  });

  it('compaction: live-баннер «контекст сжимается», итог «сжато с N токенов»', () => {
    const { rerender } = render(
      <SessionView events={[piCompactionStart('manual')]} />,
    );
    expect(screen.getByTestId('session-compaction')).toHaveTextContent('контекст сжимается');
    expect(screen.getByTestId('session-compaction')).toHaveTextContent('вручную');

    rerender(
      <SessionView
        events={[
          piCompactionEnd('итог', {
            reason: 'manual',
            result: {
              summary: 'итог',
              firstKeptEntryId: 'x',
              tokensBefore: 5000,
              estimatedTokensAfter: 1200,
            },
          }),
        ]}
      />,
    );
    expect(screen.getByTestId('session-compaction')).toHaveTextContent('сжато с');
  });

  it('две попытки суммаризации → две строки, каждая со своей подписью', () => {
    render(
      <SessionView
        events={[
          summarizationScheduled({ attempt: 1, maxAttempts: 3, delayMs: 800, errorMessage: 'terminated' }),
          summarizationAttempt('compaction', 'threshold'),
          summarizationScheduled({ attempt: 2, maxAttempts: 3, delayMs: 1600, errorMessage: 'overloaded' }),
          summarizationAttempt('branchSummary'),
          summarizationFinished,
        ]}
      />,
    );

    const notices = screen.getAllByTestId('session-retry');
    expect(notices).toHaveLength(3);
    expect(notices[0]).toHaveTextContent('попытка 1/3');
    expect(notices[0]).toHaveTextContent('через 800ms');
    expect(notices[0]).toHaveTextContent('terminated');
    expect(notices[0]).toHaveTextContent('компакция');
    expect(notices[0]).toHaveTextContent('порог');
    expect(notices[0]).not.toHaveTextContent('резюме ветки');
    expect(notices[1]).toHaveTextContent('попытка 2/3');
    expect(notices[1]).toHaveTextContent('через 1600ms');
    expect(notices[1]).toHaveTextContent('overloaded');
    expect(notices[1]).toHaveTextContent('резюме ветки');
    expect(notices[1]).not.toHaveTextContent('порог');
    expect(notices[2]).toHaveAttribute('data-state', 'end');
  });

  it('summarization attempt с неизвестным источником переживает разбор без подписи', () => {
    render(
      <SessionView
        events={[
          summarizationScheduled({ attempt: 1, maxAttempts: 2, delayMs: 500, errorMessage: 'terminated' }),
          summarizationAttempt('branchImport'),
        ]}
      />,
    );

    const notice = screen.getByTestId('session-retry');
    expect(notice).toHaveTextContent('попытка 1/2');
    expect(notice).not.toHaveTextContent('branchImport');
    expect(notice).not.toHaveTextContent('undefined');
  });

  it('queue recall: кнопка возвращает текст через onRecallQueued', () => {
    const recalled: string[] = [];
    render(
      <SessionView
        events={[piQueue(['верни меня'], [])]}
        onRecallQueued={(text) => recalled.push(text)}
      />,
    );

    fireEvent.click(screen.getByTestId('queue-recall-steer-0'));
    expect(recalled).toEqual(['верни меня']);
  });

  it('queue recall: без коллбэка кнопок возврата нет', () => {
    render(<SessionView events={[piQueue(['верни меня'], [])]} />);

    expect(screen.queryByTestId('queue-recall-steer-0')).toBeNull();
  });
});

describe('SessionView — индикатор «работает» (running)', () => {
  it('running=false → индикатора нет', () => {
    render(<SessionView events={[piThinking('x')]} />);
    expect(screen.queryByTestId('session-working')).toBeNull();
  });

  it('running без событий → «работает…»', () => {
    render(<SessionView running events={[]} />);
    expect(screen.getByTestId('session-view-empty')).toBeInTheDocument();
    const row = screen.getByTestId('session-working');
    expect(row).toHaveAttribute('data-phase', 'idle');
    expect(row).toHaveTextContent('работает…');
  });

  it('running + последнее thinking → «думает…»', () => {
    render(<SessionView running events={[piThinking('размышляю')]} />);
    const row = screen.getByTestId('session-working');
    expect(row).toHaveAttribute('data-phase', 'thinking');
    expect(row).toHaveTextContent('думает…');
  });

  it('running + незавершённый tool_use → «выполняет <tool>…»', () => {
    render(
      <SessionView running events={[piToolUse('call-1', 'bash', { command: 'ls' })]} />,
    );
    const row = screen.getByTestId('session-working');
    expect(row).toHaveAttribute('data-phase', 'tool');
    expect(row).toHaveTextContent('выполняет bash…');
  });

  it('running + последний tool_use уже с результатом → «работает…»', () => {
    render(
      <SessionView
        running
        events={[piToolUse('call-1', 'bash', {}), piToolResult('call-1', 'bash', 'ok', false, 5)]}
      />,
    );
    const row = screen.getByTestId('session-working');
    expect(row).toHaveAttribute('data-phase', 'idle');
    expect(row).toHaveTextContent('работает…');
  });

  it('running + последнее text → «печатает…»', () => {
    render(<SessionView running events={[piText('ответ')]} />);
    const row = screen.getByTestId('session-working');
    expect(row).toHaveAttribute('data-phase', 'text');
    expect(row).toHaveTextContent('печатает…');
  });

  it('running + startedAt → показывает прошедшее время', () => {
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    render(<SessionView running startedAt={startedAt} events={[piThinking('x')]} />);
    expect(screen.getByTestId('session-working-elapsed')).toHaveTextContent(/1м \d+с/);
  });

  it('несколько thinking подряд: отдельные блоки, streaming только у последнего', () => {
    render(
      <SessionView
        running
        events={[piThinking('первый'), piThinking('второй'), piThinking('третий')]}
      />,
    );
    const blocks = screen.getAllByTestId('session-thinking');
    expect(blocks).toHaveLength(3);
    expect(blocks.map((block) => block.getAttribute('data-streaming'))).toEqual([
      'false',
      'false',
      'true',
    ]);
  });
});

describe('SessionView — живое размышление (thinking_delta)', () => {
  it('running: дельты дают один live-блок с накопленным partial — без дубля', () => {
    render(
      <SessionView
        running
        events={[piMessageStart(), piThinkingDelta('первая'), piThinkingDelta(' и вторая')]}
      />,
    );

    const blocks = screen.getAllByTestId('session-thinking');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toHaveAttribute('data-streaming', 'true');
    expect(screen.getByTestId('session-thinking-text')).toHaveTextContent('первая и вторая');
    expect(screen.getByTestId('session-thinking-live')).toBeInTheDocument();
  });

  it('running: live-блок ограничен по высоте и скроллится внутри себя', () => {
    render(
      <SessionView running events={[piMessageStart(), piThinkingDelta('мысль')]} />,
    );

    const body = screen.getByTestId('session-thinking-text');
    expect(body.className).toContain('max-h-96');
    expect(body.className).toContain('overflow-auto');
  });

  it('running: живой partial делает фазу «думает» поверх предыдущего text', () => {
    render(
      <SessionView
        running
        events={[piText('вступление'), piMessageStart(), piThinkingDelta('размышляю')]}
      />,
    );

    expect(screen.getByTestId('session-working')).toHaveAttribute('data-phase', 'thinking');
    expect(screen.getByTestId('session-thinking-text')).toHaveTextContent('размышляю');
  });

  it('финальный thinking ретирит live-partial — остаётся один финальный блок', () => {
    const { rerender } = render(
      <SessionView running events={[piMessageStart(), piThinkingDelta('partial')]} />,
    );
    expect(screen.getAllByTestId('session-thinking')).toHaveLength(1);
    expect(screen.getByTestId('session-thinking-text')).toHaveTextContent('partial');

    rerender(
      <SessionView
        running
        events={[piMessageStart(), piThinkingDelta('partial'), piThinking('финальный текст')]}
      />,
    );

    const blocks = screen.getAllByTestId('session-thinking');
    expect(blocks).toHaveLength(1);
    expect(screen.getByTestId('session-thinking-text')).toHaveTextContent('финальный текст');
    expect(screen.queryByText('partial')).toBeNull();
  });

  it('не-running (персистентная) сессия: thinking_delta не рисует live-блок', () => {
    render(<SessionView events={[piMessageStart(), piThinkingDelta('partial')]} />);

    expect(screen.queryByTestId('session-thinking')).toBeNull();
  });

  it('persisted thinking без дельт рендерится как обычный блок', () => {
    render(<SessionView events={[piThinking('размышление')]} />);

    const block = screen.getByTestId('session-thinking');
    expect(block).toHaveAttribute('data-streaming', 'false');
    fireEvent.click(within(block).getByRole('button'));
    expect(screen.getByTestId('session-thinking-text')).toHaveTextContent('размышление');
  });
});

describe('SessionView — живая проза (text_delta)', () => {
  it('running: дельты дают один live-блок с накопленным partial — не по блоку на чанк', () => {
    render(
      <SessionView
        running
        events={[
          piMessageStart(),
          piTextDelta('One'),
          piTextDelta(' bug in '),
          piTextDelta('the restore section'),
        ]}
      />,
    );

    const blocks = screen.getAllByTestId('session-text-live');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toHaveTextContent('One bug in the restore section');
    expect(screen.queryAllByTestId('session-text')).toHaveLength(0);
    expect(screen.getByTestId('session-working')).toHaveAttribute('data-phase', 'text');
  });

  it('финальный text ретирит live-прозу — остаётся один финальный блок', () => {
    const { rerender } = render(
      <SessionView running events={[piMessageStart(), piTextDelta('partial')]} />,
    );
    expect(screen.getAllByTestId('session-text-live')).toHaveLength(1);

    rerender(
      <SessionView
        running
        events={[piMessageStart(), piTextDelta('partial'), piText('финальный текст')]}
      />,
    );

    expect(screen.queryByTestId('session-text-live')).toBeNull();
    expect(screen.getAllByTestId('session-text')).toHaveLength(1);
    expect(screen.getByTestId('session-text')).toHaveTextContent('финальный текст');
  });

  it('answer_model из assistant message рисуется строкой модели', () => {
    render(
      <SessionView
        events={[
          piText('ответ', {
            model: 'claude-sonnet-4-5',
            responseModel: 'claude-opus-4-1',
            thinkingLevel: 'high',
            providerThinkingLevel: 'high',
          }),
        ]}
      />,
    );

    expect(screen.getByTestId('session-answer-model')).toHaveTextContent(
      'модель claude-opus-4-1 · усилие high',
    );
  });

  it('answer_model без единого известного поля не оставляет пустого блока', () => {
    const { container } = render(
      <SessionView
        events={[
          piText('ответ', {
            model: '',
            responseModel: '',
            thinkingLevel: undefined,
            providerThinkingLevel: undefined,
          }),
        ]}
      />,
    );

    expect(screen.queryByTestId('session-answer-model')).toBeNull();
  });

  it('не-running (персистентная) сессия: text_delta не рисует live-блок', () => {
    render(<SessionView events={[piMessageStart(), piTextDelta('partial')]} />);

    expect(screen.queryByTestId('session-text-live')).toBeNull();
    expect(screen.queryAllByTestId('session-text')).toHaveLength(0);
  });
});
