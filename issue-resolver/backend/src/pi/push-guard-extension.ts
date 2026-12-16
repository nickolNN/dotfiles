import { commandOf, segments } from './read-only-extension';

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const GIT_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
]);

const PUSH_REASON =
  'pushing belongs to the engine: "git push" is blocked for every agent. Leave the change in the working copy — the backend commits, pushes and publishes the merge request after the pr step.';

function isPushInvocation(args: string[]): boolean {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? '';
    if (arg === '--') return args[index + 1] === 'push';
    if (GIT_VALUE_FLAGS.has(arg)) {
      index += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      index += 1;
      continue;
    }
    return arg === 'push';
  }
  return false;
}

function unquote(text: string): string {
  const trimmed = text.trim();
  const first = trimmed[0];
  if (
    trimmed.length >= 2 &&
    (first === "'" || first === '"') &&
    trimmed.endsWith(first)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function shellScript(segment: string): string | null {
  const match = /(?:^|\s)-[A-Za-z]*c[A-Za-z]*\s+([\s\S]*)$/.exec(segment);
  return match === null ? null : unquote(match[1] ?? '');
}

function substitutionBodies(command: string): string[] {
  const bodies: string[] = [];
  let quote: string | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? '';
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'") {
      quote = char;
      continue;
    }
    if (char === '"') {
      quote = char;
      continue;
    }
    if (char === '`') {
      const end = command.indexOf('`', index + 1);
      if (end === -1) break;
      bodies.push(command.slice(index + 1, end));
      index = end;
      continue;
    }
    if (char === '$' && command[index + 1] === '(') {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < command.length && depth > 0) {
        if (command[cursor] === '(') depth += 1;
        else if (command[cursor] === ')') depth -= 1;
        cursor += 1;
      }
      bodies.push(command.slice(index + 2, cursor - 1));
      index = cursor - 1;
    }
  }
  return bodies;
}

export function pushViolation(command: string): string | null {
  for (const body of substitutionBodies(command)) {
    const inner = pushViolation(body);
    if (inner !== null) return inner;
  }
  for (const segment of segments(command)) {
    const parsed = commandOf(segment);
    if (parsed === null) continue;
    if (parsed.name === 'git-push') return 'git push';
    if (parsed.name === 'git' && isPushInvocation(parsed.args)) {
      return 'git push';
    }
    if (parsed.name === 'xargs' || parsed.name === 'eval') {
      const inner = pushViolation(unquote(parsed.args.join(' ')));
      if (inner !== null) return inner;
    }
    if (SHELLS.has(parsed.name)) {
      const script = shellScript(segment);
      if (script !== null) {
        const inner = pushViolation(script);
        if (inner !== null) return inner;
      }
    }
  }
  return null;
}

export interface PushGuardPi {
  on(
    event: 'tool_call',
    handler: (event: {
      toolName: string;
      input?: unknown;
    }) => { block: true; reason: string } | undefined,
  ): void;
}

export default function pushGuard(pi: PushGuardPi): void {
  pi.on('tool_call', (event) => {
    if (event.toolName !== 'bash') return undefined;
    const input = event.input as { command?: unknown } | undefined;
    const command = typeof input?.command === 'string' ? input.command : '';
    if (pushViolation(command) === null) return undefined;
    return { block: true, reason: PUSH_REASON };
  });
}
