import { describe, expect, it } from 'vitest';
import type { PiSessionFileEntry } from '@issue-resolver/shared';
import { interpretSession, splitTurnsByUser } from './pi';
import {
  piAssistantMessage,
  piEntry,
  piEntryText,
  piEntryUser,
  piMessageStart,
  piText,
  piTextDelta,
  piToolResult,
  piToolUse,
} from '../../test/pi-fixtures';

function sessionInfo(): PiSessionFileEntry {
  return { type: 'session_info', id: 's1', parentId: null, timestamp: '2026-12-17T15:00:00.000Z', name: 'chat' } as PiSessionFileEntry;
}

describe('splitTurnsByUser', () => {
  it('преамбула до первого user-сообщения относится к первому ходу', () => {
    const entries = [
      sessionInfo(),
      piEntryUser('Первый вопрос'),
      piEntryText('Первый ответ'),
      piEntryUser('Второй вопрос'),
      piEntryText('Второй ответ'),
    ];
    const turns = splitTurnsByUser(entries);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toHaveLength(3);
    expect(turns[1]).toHaveLength(2);
  });

  it('сессия без user-сообщений — один ход', () => {
    const turns = splitTurnsByUser([sessionInfo(), piEntryText('ответ')]);
    expect(turns).toHaveLength(1);
  });

  it('пустая сессия — пустой список', () => {
    expect(splitTurnsByUser([])).toEqual([]);
  });
});

describe('interpretSession — склейка истории и live', () => {
  it('live message_end с timestamp из истории не дублируется', () => {
    const message = piAssistantMessage([{ type: 'text', text: 'ответ' }]);
    const entries = [piEntry(message)];
    const live = [{ type: 'message_end', message }];
    const analyzed = interpretSession({ entries, events: live });
    expect(analyzed.visible.filter((item) => item.type === 'text')).toHaveLength(1);
  });

  it('live tool_execution_end с toolCallId из истории не дублируется', () => {
    const entries = [
      piEntry({
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 1733234403000,
      }),
    ];
    const live = [piToolResult('c1', 'bash', 'ok')];
    const analyzed = interpretSession({ entries, events: live });
    expect(analyzed.visible.filter((item) => item.type === 'tool_result')).toHaveLength(1);
  });

  it('дельты накапливаются в live-прозу, message_end фиксирует блок', () => {
    const analyzed = interpretSession({
      events: [piMessageStart(), piTextDelta('Раз'), piTextDelta(' два')],
    });
    expect(analyzed.liveText).toBe('Раз два');
    expect(analyzed.visible).toHaveLength(0);

    const ended = interpretSession({
      events: [piMessageStart(), piTextDelta('Раз'), piText('Раз два')],
    });
    expect(ended.liveText).toBeNull();
    expect(ended.visible.some((item) => item.type === 'text' && item.text === 'Раз два')).toBe(true);
  });

  it('tool_execution_start после assistant toolCall не дублирует tool_use', () => {
    const message = piAssistantMessage([
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
    ]);
    const analyzed = interpretSession({
      events: [{ type: 'message_end', message }, piToolUse('c1', 'bash', { command: 'ls' })],
    });
    expect(analyzed.visible.filter((item) => item.type === 'tool_use')).toHaveLength(1);
  });
});
