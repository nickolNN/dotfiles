import { prettyJsonValue } from '../../lib/json';

const LABEL_MAX_CHARS = 120;
const SUMMARY_KEYS = [
  'command',
  'path',
  'file_path',
  'pattern',
  'query',
  'id',
  'name',
  'title',
  'task',
  'message',
  'text',
  'url',
];

function asRecord(args: unknown): Record<string, unknown> | null {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > LABEL_MAX_CHARS
    ? `${collapsed.slice(0, LABEL_MAX_CHARS - 1)}…`
    : collapsed;
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim().length > 0) ?? '';
}

function lineNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed)
    ? parsed
    : undefined;
}

function readRange(offset: unknown, limit: unknown): string {
  if (offset == null && limit == null) return '';
  const start = offset == null ? 1 : lineNumber(offset);
  if (start === undefined) return '';
  if (limit == null) return `:${start}`;
  const count = lineNumber(limit);
  if (count === undefined) return '';
  const end = start + count - 1;
  return `:${start}${end ? `-${end}` : ''}`;
}

function pathOf(record: Record<string, unknown> | null): string | null {
  return str(record?.file_path) ?? str(record?.path);
}

function genericLabel(record: Record<string, unknown> | null): string {
  if (!record) return 'arguments';
  for (const key of SUMMARY_KEYS) {
    const value = str(record[key]);
    if (value) return oneLine(value);
  }
  const json = JSON.stringify(record);
  return json && json !== '{}' ? oneLine(json) : 'arguments';
}

function taskCountLabel(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} задача`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${count} задачи`;
  }
  return `${count} задач`;
}

export function toolCallLabel(toolName: string, args: unknown): string {
  const record = asRecord(args);
  switch (toolName) {
    case 'bash':
    case 'powershell': {
      const command = str(record?.command);
      if (!command) return 'arguments';
      const timeout = record?.timeout;
      const suffix =
        typeof timeout === 'number' && timeout > 0
          ? ` (timeout ${timeout}s)`
          : '';
      return oneLine(command) + suffix;
    }
    case 'codemode': {
      const code = str(record?.code);
      return code ? oneLine(firstLine(code)) : 'arguments';
    }
    case 'read': {
      const path = pathOf(record);
      return path
        ? oneLine(path) + readRange(record?.offset, record?.limit)
        : 'arguments';
    }
    case 'edit':
    case 'write': {
      const path = pathOf(record);
      return path ? oneLine(path) : 'arguments';
    }
    case 'grep': {
      let label = `/${str(record?.pattern) ?? ''}/ in ${str(record?.path) ?? '.'}`;
      const glob = str(record?.glob);
      if (glob) label += ` (${glob})`;
      if (record?.limit != null) label += ` limit ${record.limit}`;
      return oneLine(label);
    }
    case 'find': {
      let label = `${str(record?.pattern) ?? ''} in ${str(record?.path) ?? '.'}`;
      if (record?.limit != null) label += ` (limit ${record.limit})`;
      return oneLine(label);
    }
    case 'ls':
      return oneLine(str(record?.path) ?? '.');
    case 'skill':
      return oneLine(str(record?.id) ?? 'arguments');
    case 'question':
      return oneLine(str(record?.title) ?? 'arguments');
    case 'subagent': {
      const agent = str(record?.agent);
      if (agent) {
        const task = str(record?.task);
        return oneLine(task ? `${agent}: ${firstLine(task)}` : agent);
      }
      const tasks = record?.tasks ?? record?.chain;
      if (Array.isArray(tasks) && tasks.length > 0) {
        return taskCountLabel(tasks.length);
      }
      return 'arguments';
    }
    default:
      return genericLabel(record);
  }
}

export function toolCallBody(toolName: string, args: unknown): string {
  const record = asRecord(args);
  if (toolName === 'bash' || toolName === 'powershell') {
    const command = str(record?.command);
    if (command) return command;
  }
  if (toolName === 'codemode') {
    const code = str(record?.code);
    if (code) return code;
  }
  return prettyJsonValue(args);
}

export function toolResultLabel(resultText: string): string {
  const line = firstLine(resultText);
  return line ? oneLine(line) : 'result';
}
