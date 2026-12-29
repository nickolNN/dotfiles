import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import appendTaskNotesExtension, {
  appendTaskNotesOutcome,
  type AppendTaskNotesToolDefinition,
} from '../src/pi/append-task-notes-extension';
import proposeIterationExtension, {
  PROPOSE_ITERATION_TITLE,
  proposeIterationOutcome,
  type ProposeIterationCtx,
  type ProposeIterationToolDefinition,
} from '../src/pi/propose-iteration-extension';
import { sessionArgs, stepAgentEnv } from '../src/pi/rpc-spawn';

beforeEach(() => {
  process.env.PI_MANAGER_ASK = '1';
});

afterEach(() => {
  delete process.env.PI_MANAGER_ASK;
  vi.restoreAllMocks();
});

function confirmCtx(answer: boolean, hasUI = true): ProposeIterationCtx {
  return { hasUI, ui: { confirm: async () => answer } };
}

describe('propose_iteration tool', () => {
  it('registers only for manager ask runs', () => {
    let registered: ProposeIterationToolDefinition | undefined;
    proposeIterationExtension({
      registerTool: (tool) => {
        registered = tool;
      },
    });
    expect(registered?.name).toBe('propose_iteration');
    expect(registered?.parameters).toMatchObject({ required: ['context'] });

    delete process.env.PI_MANAGER_ASK;
    let gated: ProposeIterationToolDefinition | undefined;
    proposeIterationExtension({
      registerTool: (tool) => {
        gated = tool;
      },
    });
    expect(gated).toBeUndefined();
  });

  it('passes the title and context to confirm and returns acceptance', async () => {
    let seen: { title: string; message: string } | undefined;
    const ctx: ProposeIterationCtx = {
      hasUI: true,
      ui: {
        confirm: async (title, message) => {
          seen = { title, message };
          return true;
        },
      },
    };
    const out = await proposeIterationOutcome({ context: 'Доработать X' }, ctx);
    expect(seen).toEqual({
      title: PROPOSE_ITERATION_TITLE,
      message: 'Доработать X',
    });
    expect(out.content[0]?.text).toBe('User accepted the iteration proposal');
    expect(out.details.confirmed).toBe(true);
    expect(out.isError).toBeFalsy();
  });

  it('returns the decline text when the user cancels', async () => {
    const out = await proposeIterationOutcome(
      { context: 'Доработать X' },
      confirmCtx(false),
    );
    expect(out.content[0]?.text).toBe('User declined the iteration proposal');
    expect(out.details.cancelled).toBe(true);
  });

  it('errors without dialog UI', async () => {
    const out = await proposeIterationOutcome(
      { context: 'x' },
      confirmCtx(true, false),
    );
    expect(out.isError).toBe(true);
    expect(out.details.error).toBe('no-ui');
  });
});

describe('append_task_notes tool', () => {
  it('registers only for manager ask runs', () => {
    let registered: AppendTaskNotesToolDefinition | undefined;
    appendTaskNotesExtension({
      registerTool: (tool) => {
        registered = tool;
      },
    });
    expect(registered?.name).toBe('append_task_notes');
    expect(registered?.parameters).toMatchObject({ required: ['text'] });

    delete process.env.PI_MANAGER_ASK;
    let gated: AppendTaskNotesToolDefinition | undefined;
    appendTaskNotesExtension({
      registerTool: (tool) => {
        gated = tool;
      },
    });
    expect(gated).toBeUndefined();
  });

  it('appends to an existing TASK-NOTES.md in the working folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-task-notes-'));
    try {
      writeFileSync(join(dir, 'TASK-NOTES.md'), '# Notes\n', 'utf8');
      vi.spyOn(process, 'cwd').mockReturnValue(dir);
      const out = await appendTaskNotesOutcome({ text: 'новая заметка' });
      expect(out.details.appended).toBe(true);
      expect(out.isError).toBeFalsy();
      const content = readFileSync(join(dir, 'TASK-NOTES.md'), 'utf8');
      expect(content.startsWith('# Notes\n')).toBe(true);
      expect(content.endsWith('\n\nновая заметка')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates TASK-NOTES.md when absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ir-task-notes-'));
    try {
      vi.spyOn(process, 'cwd').mockReturnValue(dir);
      const out = await appendTaskNotesOutcome({ text: 'первая заметка' });
      expect(out.details.appended).toBe(true);
      expect(readFileSync(join(dir, 'TASK-NOTES.md'), 'utf8')).toBe(
        '\n\nпервая заметка',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('manager ask spawn wiring', () => {
  it('sessionArgs loads both chat extensions for an ask run', () => {
    const args = sessionArgs({ managerAsk: true });
    const extensions = args.filter((_, index) => args[index - 1] === '--extension');
    expect(
      extensions.some((path) => path.includes('propose-iteration-extension')),
    ).toBe(true);
    expect(
      extensions.some((path) => path.includes('append-task-notes-extension')),
    ).toBe(true);
  });

  it('sessionArgs omits the chat extensions otherwise', () => {
    const args = sessionArgs({});
    const extensions = args.filter((_, index) => args[index - 1] === '--extension');
    expect(
      extensions.some(
        (path) =>
          path.includes('propose-iteration-extension') ||
          path.includes('append-task-notes-extension'),
      ),
    ).toBe(false);
  });

  it('stepAgentEnv sets PI_MANAGER_ASK only for ask runs', () => {
    const ask = stepAgentEnv(
      { PATH: '/usr/bin' },
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(ask.PI_MANAGER_ASK).toBe('1');
    const plain = stepAgentEnv({ PATH: '/usr/bin' });
    expect(plain.PI_MANAGER_ASK).toBeUndefined();
  });
});
