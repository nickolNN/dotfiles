export const PROPOSE_ITERATION_TITLE = 'Предложить итерацию';

export interface ProposeIterationParams {
  context: string;
}

export interface ProposeIterationUi {
  confirm(title: string, message: string): Promise<boolean>;
}

export interface ProposeIterationCtx {
  hasUI: boolean;
  ui: ProposeIterationUi;
}

export interface ProposeIterationOutcome {
  content: { type: 'text'; text: string }[];
  details: { confirmed?: boolean; cancelled?: boolean; error?: string };
  isError?: boolean;
}

export interface ProposeIterationToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: ProposeIterationParams,
    signal: unknown,
    onUpdate: unknown,
    ctx: ProposeIterationCtx,
  ): Promise<ProposeIterationOutcome>;
}

export interface ProposeIterationPi {
  registerTool(tool: ProposeIterationToolDefinition): void;
}

export async function proposeIterationOutcome(
  params: ProposeIterationParams,
  ctx: ProposeIterationCtx,
): Promise<ProposeIterationOutcome> {
  if (!ctx.hasUI) {
    return {
      content: [
        { type: 'text', text: 'propose_iteration: this session has no dialog UI' },
      ],
      details: { error: 'no-ui' },
      isError: true,
    };
  }
  const ok = await ctx.ui.confirm(PROPOSE_ITERATION_TITLE, params.context);
  return {
    content: [
      {
        type: 'text',
        text: ok
          ? 'User accepted the iteration proposal'
          : 'User declined the iteration proposal',
      },
    ],
    details: ok ? { confirmed: true } : { cancelled: true },
  };
}

export default function proposeIterationExtension(pi: ProposeIterationPi): void {
  if (process.env.PI_MANAGER_ASK !== '1') return;
  pi.registerTool({
    name: 'propose_iteration',
    label: 'Propose iteration',
    description:
      'Propose a new iteration of work on this task. Pass the full context for ' +
      'the iteration as `context`: what to do and why, grounded in the task ' +
      'state. The user sees a confirmation dialog and accepts or declines; the ' +
      'tool returns their decision. Never invent work the user did not ask for.',
    promptSnippet: 'Propose a new iteration; the user confirms it',
    parameters: {
      type: 'object',
      properties: {
        context: {
          type: 'string',
          description: 'The context for the proposed iteration: what to do and why',
        },
      },
      required: ['context'],
    },
    execute: (_toolCallId, params, _signal, _onUpdate, ctx) =>
      proposeIterationOutcome(params, ctx),
  });
}
