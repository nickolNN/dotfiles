import { describe, expect, it } from 'vitest';
import {
  toolCallBody,
  toolCallLabel,
  toolResultLabel,
} from './tool-summary';

describe('toolCallLabel — заголовок вызова как в TUI', () => {
  it('bash показывает команду и timeout', () => {
    expect(
      toolCallLabel('bash', { command: 'ls -la', timeout: 30 }),
    ).toBe('ls -la (timeout 30s)');
  });

  it('bash без команды оставляет запасную подпись', () => {
    expect(toolCallLabel('bash', {})).toBe('arguments');
    expect(toolCallLabel('bash', null)).toBe('arguments');
  });

  it('длинная команда сворачивается в одну строку с обрезкой', () => {
    const label = toolCallLabel('bash', {
      command: `echo one\n${'x'.repeat(200)}`,
    });
    expect(label).not.toContain('\n');
    expect(label.length).toBeLessThanOrEqual(120);
    expect(label.endsWith('…')).toBe(true);
    expect(label.startsWith('echo one xxx')).toBe(true);
  });

  it('codemode показывает первую непустую строку скрипта', () => {
    expect(
      toolCallLabel('codemode', {
        code: '\n\nconst r = await tools.read({ path: "a" });\nreturn r;',
      }),
    ).toBe('const r = await tools.read({ path: "a" });');
  });

  it('read показывает путь и диапазон строк', () => {
    expect(toolCallLabel('read', { path: 'src/a.ts' })).toBe('src/a.ts');
    expect(
      toolCallLabel('read', { path: 'src/a.ts', offset: 10, limit: 5 }),
    ).toBe('src/a.ts:10-14');
    expect(toolCallLabel('read', { path: 'src/a.ts', offset: 7 })).toBe(
      'src/a.ts:7',
    );
    expect(
      toolCallLabel('read', { file_path: 'src/a.ts', limit: 3 }),
    ).toBe('src/a.ts:1-3');
  });

  it('edit и write показывают путь', () => {
    expect(toolCallLabel('edit', { path: 'src/a.ts', edits: [] })).toBe(
      'src/a.ts',
    );
    expect(toolCallLabel('write', { file_path: 'b.md' })).toBe('b.md');
  });

  it('grep показывает паттерн, путь, glob и limit', () => {
    expect(
      toolCallLabel('grep', {
        pattern: 'foo',
        path: 'src',
        glob: '*.ts',
        limit: 10,
      }),
    ).toBe('/foo/ in src (*.ts) limit 10');
    expect(toolCallLabel('grep', { pattern: 'foo' })).toBe('/foo/ in .');
  });

  it('find показывает паттерн и путь', () => {
    expect(
      toolCallLabel('find', { pattern: '*.ts', path: 'src', limit: 5 }),
    ).toBe('*.ts in src (limit 5)');
  });

  it('ls без пути показывает текущий каталог', () => {
    expect(toolCallLabel('ls', {})).toBe('.');
    expect(toolCallLabel('ls', { path: 'src' })).toBe('src');
  });

  it('skill и question показывают id и заголовок', () => {
    expect(toolCallLabel('skill', { id: 'tdd' })).toBe('tdd');
    expect(toolCallLabel('question', { title: 'Выбор варианта' })).toBe(
      'Выбор варианта',
    );
  });

  it('subagent показывает агента и первую строку задачи', () => {
    expect(
      toolCallLabel('subagent', {
        agent: 'worker',
        task: 'первая строка\nвторая строка',
      }),
    ).toBe('worker: первая строка');
    expect(
      toolCallLabel('subagent', { tasks: [{ agent: 'a' }, { agent: 'b' }] }),
    ).toBe('2 задачи');
  });

  it('subagent склоняет число задач по-русски', () => {
    const label = (count: number) =>
      toolCallLabel('subagent', {
        tasks: Array.from({ length: count }, () => ({})),
      });
    expect(label(1)).toBe('1 задача');
    expect(label(3)).toBe('3 задачи');
    expect(label(4)).toBe('4 задачи');
    expect(label(5)).toBe('5 задач');
    expect(label(11)).toBe('11 задач');
    expect(label(12)).toBe('12 задач');
    expect(label(14)).toBe('14 задач');
    expect(label(21)).toBe('21 задача');
    expect(label(22)).toBe('22 задачи');
    expect(label(25)).toBe('25 задач');
    expect(label(111)).toBe('111 задач');
    expect(label(112)).toBe('112 задач');
  });

  it('неизвестный инструмент берёт первое осмысленное поле', () => {
    expect(
      toolCallLabel('mcp__search__query', { query: 'как чинить X', topK: 5 }),
    ).toBe('как чинить X');
    expect(toolCallLabel('round', { questions: ['a', 'b'] })).toBe(
      '{"questions":["a","b"]}',
    );
    expect(toolCallLabel('round', {})).toBe('arguments');
  });
});

describe('toolCallBody — раскрытое тело вызова', () => {
  it('bash и codemode раскрываются сырым текстом, без JSON-обёртки', () => {
    expect(toolCallBody('bash', { command: 'ls -la\npwd' })).toBe(
      'ls -la\npwd',
    );
    expect(toolCallBody('codemode', { code: 'return 1;' })).toBe(
      'return 1;',
    );
  });

  it('остальные инструменты раскрываются pretty-JSON', () => {
    expect(toolCallBody('read', { path: 'a.ts' })).toBe(
      '{\n  "path": "a.ts"\n}',
    );
  });

  it('bash без строковой команды падает обратно в JSON', () => {
    expect(toolCallBody('bash', { command: 42 })).toBe(
      '{\n  "command": 42\n}',
    );
  });
});

describe('toolResultLabel — заголовок результата', () => {
  it('показывает первую непустую строку вывода', () => {
    expect(toolResultLabel('\nfile-a\nfile-b')).toBe('file-a');
  });

  it('пустой вывод оставляет запасную подпись', () => {
    expect(toolResultLabel('')).toBe('result');
    expect(toolResultLabel('  \n ')).toBe('result');
  });

  it('длинная строка обрезается', () => {
    const label = toolResultLabel('y'.repeat(300));
    expect(label.length).toBeLessThanOrEqual(120);
    expect(label.endsWith('…')).toBe(true);
  });
});