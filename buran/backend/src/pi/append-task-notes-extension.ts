import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { messageOf } from '../util/errors';

export interface AppendTaskNotesParams {
  text: string;
}

export interface AppendTaskNotesOutcome {
  content: { type: 'text'; text: string }[];
  details: { appended?: boolean; error?: string };
  isError?: boolean;
}

export interface AppendTaskNotesToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: AppendTaskNotesParams,
    signal: unknown,
    onUpdate: unknown,
  ): Promise<AppendTaskNotesOutcome>;
}

export interface AppendTaskNotesPi {
  registerTool(tool: AppendTaskNotesToolDefinition): void;
}

export async function appendTaskNotesOutcome(
  params: AppendTaskNotesParams,
): Promise<AppendTaskNotesOutcome> {
  const path = join(process.cwd(), 'TASK-NOTES.md');
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `\n\n${params.text}`, 'utf8');
  } catch (error) {
    return {
      content: [
        { type: 'text', text: `append_task_notes failed: ${messageOf(error)}` },
      ],
      details: { error: 'write-failed' },
      isError: true,
    };
  }
  return {
    content: [{ type: 'text', text: 'Appended the note to TASK-NOTES.md' }],
    details: { appended: true },
  };
}

export default function appendTaskNotesExtension(pi: AppendTaskNotesPi): void {
  if (process.env.PI_MANAGER_ASK !== '1') return;
  pi.registerTool({
    name: 'append_task_notes',
    label: 'Append task notes',
    description:
      'Append a durable note to TASK-NOTES.md at the working-folder root. ' +
      'Use it for decisions and facts the next iteration must not lose.',
    promptSnippet: 'Append a durable note to TASK-NOTES.md',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note text to append' },
      },
      required: ['text'],
    },
    execute: (_toolCallId, params) => appendTaskNotesOutcome(params),
  });
}
