import {
  IssueRunKind,
  PipelineStep,
  SessionAddress,
  StepRunStatus,
} from '@issue-resolver/shared';
import type { SessionEvent, ThinkingLevel } from '@issue-resolver/shared';
import { ManagerChatStatus } from '../db/schema';
import { startAgentSession } from '../pi/agent-session';
import { PROPOSE_ITERATION_TITLE } from '../pi/propose-iteration-extension';
import { runTarget } from '../pi/session-registry';
import { issueSessionDir, sessionDisplayName } from '../pi/session-paths';
import { stallRecoveries } from '../pi/stall-recovery';
import { stepExcludeTools } from '../pi/tool-policy';
import {
  finishManagerChat,
} from '../repositories/manager-chats.repo';
import { createActiveRuns, skipIfActive } from '../util/active-runs';
import { buildManagerPrompt } from './manager-prompt';
import type { ManagerRunDeps } from './manager-run/types';
import { MANAGER_CHAT_SYSTEM_APPEND } from './prompts';
import { readPrompt } from './prompts/loader';
import { stepStatusEvent } from './sse-events';
import {
  resolveAgentStallTimeoutMs,
  withAgentStallGuard,
} from './timeout';

export type ManagerAskDeps = ManagerRunDeps;

export interface RunManagerAskInput {
  issueId: string;
  containerName: string;
  hostDir: string;
  issueTitle: string;
  description: string;
  repoPaths: string[];
  question: string;
  chatId: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface PendingProposal {
  issueId: string;
  title: string;
  context: string;
  createdAt: number;
}

const activeManagerAsks = createActiveRuns();

export function isManagerAskActive(issueId: string): boolean {
  return activeManagerAsks.has(issueId);
}

export function markManagerAskActive(issueId: string): void {
  activeManagerAsks.add(issueId);
}

export function unmarkManagerAskActive(issueId: string): void {
  activeManagerAsks.delete(issueId);
}

const pendingProposals = new Map<string, PendingProposal>();

export const PENDING_PROPOSAL_TTL_MS = 60 * 60_000;

function pruneExpiredProposals(now: number): void {
  for (const [id, proposal] of pendingProposals) {
    if (now - proposal.createdAt >= PENDING_PROPOSAL_TTL_MS) {
      pendingProposals.delete(id);
    }
  }
}

export function takePendingProposal(
  questionId: string,
  issueId: string,
): PendingProposal | undefined {
  pruneExpiredProposals(Date.now());
  const proposal = pendingProposals.get(questionId);
  if (!proposal || proposal.issueId !== issueId) return undefined;
  pendingProposals.delete(questionId);
  return proposal;
}

export function peekPendingProposalForIssue(
  issueId: string,
): { id: string; proposal: PendingProposal } | null {
  pruneExpiredProposals(Date.now());
  let found: { id: string; proposal: PendingProposal } | null = null;
  for (const [id, proposal] of pendingProposals) {
    if (proposal.issueId === issueId) found = { id, proposal };
  }
  return found;
}

export function finalAssistantText(events: SessionEvent[]): string {
  let lastTool = -1;
  events.forEach((event, index) => {
    if (event.type === 'tool_use' || event.type === 'tool_result') lastTool = index;
  });
  return events
    .slice(lastTool + 1)
    .filter((event) => event.type === 'text')
    .map((event) => event.text)
    .join('\n')
    .trim();
}

export async function runManagerAskAgent(
  deps: ManagerAskDeps,
  input: RunManagerAskInput,
): Promise<void> {
  const askRunId = SessionAddress.forIssueRun(
    input.issueId,
    IssueRunKind.managerAsk,
  ).toString();

  if (skipIfActive(isManagerAskActive, IssueRunKind.managerAsk, input.issueId)) {
    await finishManagerChat(deps.db, input.chatId, {
      answer: null,
      status: ManagerChatStatus.failed,
    });
    return;
  }
  markManagerAskActive(input.issueId);
  const startedAt = Date.now();

  const session = startAgentSession(
    { sse: deps.sse },
    {
      issueId: input.issueId,
      sessionId: askRunId,
      onEvent: (event) => {
        if (
          event.type === 'question' &&
          event.method === 'confirm' &&
          event.title === PROPOSE_ITERATION_TITLE
        ) {
          pruneExpiredProposals(Date.now());
          pendingProposals.set(event.id, {
            issueId: input.issueId,
            title: event.title,
            context: event.message ?? '',
            createdAt: Date.now(),
          });
        }
      },
    },
  );

  let status: StepRunStatus = StepRunStatus.failed;
  let answer: string | null = null;
  try {
    const prompt = [
      await buildManagerPrompt(deps.db, deps, {
        issueId: input.issueId,
        issueTitle: input.issueTitle,
        description: input.description,
        repoPaths: input.repoPaths,
      }),
      `## User question\n\n${input.question}`,
      readPrompt('manager-chat.md'),
    ].join('\n\n');
    const managerRun = deps.pi.run(input.containerName, prompt, {
      cwd: input.hostDir,
      tools: ['read', 'bash', 'propose_iteration', 'append_task_notes'],
      managerAsk: true,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      stepRunId: askRunId,
      issueId: input.issueId,
      registry: deps.control,
      sessionDir: issueSessionDir(input.issueId),
      excludeTools: stepExcludeTools(),
      skills: ['task-manager'],
      systemAppend: MANAGER_CHAT_SYSTEM_APPEND,
      sessionName:
        sessionDisplayName({ step: PipelineStep.manager, issueId: input.issueId }) +
        ' chat',
      ...session.callbacks,
    });
    const stallMs = resolveAgentStallTimeoutMs();
    const result = await withAgentStallGuard(managerRun, {
      stallMs,
      label: 'manager ask agent',
      activity: () => session.activity(),
      recover: stallRecoveries({
        control: deps.control,
        target: runTarget(askRunId),
        graceMs: stallMs,
      }),
      onStall: () => {
        void deps.control?.send(runTarget(askRunId), {
          type: 'abort_retry',
        });
        deps.control?.abort(askRunId);
      },
    });
    status =
      result.exitCode === 0 ? StepRunStatus.success : StepRunStatus.failed;
    answer = finalAssistantText(result.events ?? []) || '(менеджер не ответил)';
  } catch (error) {
    console.error('manager ask failed', { issueId: input.issueId, error });
    status = StepRunStatus.failed;
    answer = null;
  } finally {
    session.stop();
    unmarkManagerAskActive(input.issueId);
    await finishManagerChat(deps.db, input.chatId, {
      answer,
      status:
        status === StepRunStatus.success
          ? ManagerChatStatus.success
          : ManagerChatStatus.failed,
    });
  }

  deps.sse.publish(stepStatusEvent(input.issueId, askRunId, status));
  const durationMs = Date.now() - startedAt;
  console.log(
    `manager ask finished: issue=${input.issueId} status=${status} durationMs=${durationMs}`,
  );
}
