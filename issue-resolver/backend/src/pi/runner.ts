import type { ControlResult, PiLiveEvent, PromptMode, PromptResult, StepExecutionResult } from '@issue-resolver/shared';
import { PipelineStep, StepReportStatus } from '@issue-resolver/shared';

export interface PiRunOptions {
  model?: string;
  thinkingLevel?: string;
  cwd?: string;
  tools?: string[];
  excludeTools?: string[];
  childConcurrency?: number;
  childAllow?: string;
  childRosterDir?: string;
  readOnly?: boolean;
  round?: boolean;
  managerAsk?: boolean;
  autonomous?: boolean;
  skills?: string[];
  timeoutMs?: number;
  sessionId?: string;
  sessionDir?: string;
  systemAppend?: string;
  sessionName?: string;
  stepRunId?: string;
  iterationId?: string;
  issueId?: string;
  registry?: import('../pi/session-registry').StepSessionRegistry;
  agent?: import('../pi/session-registry').StepAgentInfo;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onEvent?: (event: PiLiveEvent) => void;
}

export interface PiRunner {
  run(
    containerName: string,
    prompt: string,
    options?: PiRunOptions,
  ): Promise<StepExecutionResult>;
}

export interface PiRunCall {
  containerName: string;
  prompt: string;
  options?: PiRunOptions;
}

export interface PiControlCall {
  kind: 'steer' | 'abort' | 'respond' | 'prompt' | 'send';
  stepRunId: string;
  text?: string;
  mode?: PromptMode;
  command?: Record<string, unknown>;
  payload?: import('./session-registry').UiResponsePayload;
}

const DEFAULT_STEP: PipelineStep = PipelineStep.resolve;

const DEMO_EVENTS: PiLiveEvent[] = [
  {
    type: 'tool_execution_start',
    toolCallId: 'demo-tool-1',
    toolName: 'bash',
    args: { command: 'pwd' },
  },
  {
    type: 'tool_execution_end',
    toolCallId: 'demo-tool-1',
    toolName: 'bash',
    isError: false,
    durationMs: 12,
    result: { content: [{ type: 'text', text: '/workspace' }] },
  },
];

const defaultSuccess = (): StepExecutionResult => ({
  step: DEFAULT_STEP,
  exitCode: 0,
  report: { status: StepReportStatus.pass, summary: 'ok' },
  stdout: '',
  stderr: '',
});

export class FakePiRunner implements PiRunner {
  readonly calls: PiRunCall[] = [];
  readonly controlCalls: PiControlCall[] = [];
  private readonly replayQueue: { result: StepExecutionResult; events: PiLiveEvent[] }[] = [];

  enqueue(result: StepExecutionResult, events?: PiLiveEvent[]): void {
    this.replayQueue.push({ result, events: events ?? DEMO_EVENTS });
  }

  run(
    containerName: string,
    prompt: string,
    options?: PiRunOptions,
  ): Promise<StepExecutionResult> {
    this.calls.push({ containerName, prompt, options });
    const queued = this.replayQueue.shift();
    const result = queued?.result ?? defaultSuccess();
    const events = queued?.events ?? DEMO_EVENTS;
    const opts = options ?? {};

    if (result.stdout) opts.onStdout?.(result.stdout);
    if (result.stderr) opts.onStderr?.(result.stderr);

    for (const event of events) opts.onEvent?.(event);

    const { registry, stepRunId, iterationId } = opts;
    if (registry && stepRunId) {
      registry.register(stepRunId, iterationId ?? stepRunId, {
        steer: (text) =>
          this.controlCalls.push({ kind: 'steer', stepRunId, text }),
        abort: () => this.controlCalls.push({ kind: 'abort', stepRunId }),
        respond: (payload) =>
          this.controlCalls.push({ kind: 'respond', stepRunId, payload }),
        prompt: (message, mode): Promise<PromptResult> => {
          this.controlCalls.push({
            kind: 'prompt',
            stepRunId,
            text: message,
            ...(mode ? { mode } : {}),
          });
          return Promise.resolve({ ok: true, disposition: 'started' });
        },
        send: (command): Promise<ControlResult> => {
          this.controlCalls.push({ kind: 'send', stepRunId, command });
          return Promise.resolve({ ok: true });
        },
      }, opts.agent);
    }

    return Promise.resolve(result);
  }
}