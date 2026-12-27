import {
  extractRepoNameFromUrl,
  isThinkingLevel,
  IssueRunKind,
  SessionAddress,
} from '@issue-resolver/shared';
import type { Iteration } from '@issue-resolver/shared';
import type { UiResponsePayload } from '../../pi/session-registry';
import {
  createManagerChat,
  listManagerChats,
} from '../../repositories/manager-chats.repo';
import { listIssueRepositories } from '../../repositories/issue-repositories.repo';
import {
  createNextIteration,
  startIterationIssue,
} from '../../workflow/start-iteration';
import {
  isManagerAskActive,
  peekPendingProposalForIssue,
  runManagerAskAgent,
  takePendingProposal,
} from '../../workflow/manager-ask';
import { managerModelFor } from '../../workflow/manager-settings';
import { findSessionFile } from '../../pi/session-file';
import { sendSessionNdjson } from '../session-ndjson';
import {
  containerNameFor,
  DEFAULT_WORKSPACE_ROOT,
  workspaceHostDirFor,
} from '../../workspace/paths';
import { badRequest, conflict, notFound } from '../params';
import type { IssuesContext } from './context';
import { ROUTE_PATH } from './paths';
import { combineIterationSteps } from './pipeline';

async function createProposedIteration(
  ctx: IssuesContext,
  issueId: string,
  context: string,
): Promise<Iteration | null> {
  const { db, deps, service, config } = ctx;
  const issue = service.getIssue(db, config, issueId);
  if (!issue) return null;
  const repositories = listIssueRepositories(db, issueId);
  const createMr = repositories.some((repository) => repository.create_mr);
  const steps = combineIterationSteps(issue.pipeline_steps, createMr);
  const created = await createNextIteration(db, deps, {
    issue: startIterationIssue(issue, steps),
    iteration: {
      issueId,
      context,
      reviewContext: '',
      isReviewNeed: false,
      steps,
      model: null,
      thinking_level: null,
      step_models: undefined,
      step_thinking_levels: undefined,
      worker_count: undefined,
    },
    repositories,
    devops: {},
  });
  return created.ok ? created.iteration : null;
}

export function registerIssueManagerChat(ctx: IssuesContext): void {
  const { app, db, deps, service, config } = ctx;

  app.post<{
    Params: { id: string };
    Body: { question?: unknown; model?: unknown; thinking?: unknown };
  }>(`${ROUTE_PATH}/:id/manager/ask`, async (request, reply) => {
    const { id } = request.params;
    const issue = service.getIssue(db, config, id);
    if (!issue) {
      return notFound(reply, 'issue not found');
    }
    const question = request.body?.question;
    if (typeof question !== 'string' || question.trim().length === 0) {
      return badRequest(reply, 'question is required');
    }
    if (isManagerAskActive(id)) {
      return conflict(reply, 'manager ask already active');
    }

    const askRunId = SessionAddress.forIssueRun(
      id,
      IssueRunKind.managerAsk,
    ).toString();
    const bodyModel = request.body?.model;
    const model =
      typeof bodyModel === 'string' && bodyModel.trim().length > 0
        ? bodyModel
        : managerModelFor(db, id);
    const thinkingLevel = isThinkingLevel(request.body?.thinking)
      ? request.body.thinking
      : undefined;
    const chat = await createManagerChat(db, {
      issueId: id,
      question,
      askRunId,
      model,
    });

    const hostDir = workspaceHostDirFor(
      deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
      id,
    );
    const repoWorkspaces = (issue.repositories ?? []).map(
      (repo) => `/${extractRepoNameFromUrl(repo.repository_url)}`,
    );
    void runManagerAskAgent({ ...deps, db }, {
      issueId: id,
      containerName: containerNameFor(id),
      hostDir,
      issueTitle: issue.title,
      description: issue.description ?? '',
      repoPaths: repoWorkspaces,
      question,
      chatId: chat.id,
      model,
      thinkingLevel,
    }).catch((error) => console.error('manager ask failed', error));

    return reply.code(202).send({ ok: true, askRunId, chatId: chat.id });
  });

  app.get<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/manager/chat`,
    async (request, reply) => {
      const { id } = request.params;
      if (!service.getIssue(db, config, id)) {
        return notFound(reply, 'issue not found');
      }
      const pending = peekPendingProposalForIssue(id);
      const sessionId = SessionAddress.forIssueRun(
        id,
        IssueRunKind.managerAsk,
      ).toString();
      const chats = (await listManagerChats(db, id)).map((chat) => ({
        id: chat.id,
        question: chat.question,
        answer: chat.answer,
        status: chat.status,
        ask_run_id: chat.ask_run_id,
        model: chat.model,
        sessionId,
        created_at: chat.created_at,
        updated_at: chat.updated_at,
      }));
      return {
        chats,
        active: isManagerAskActive(id),
        pending_proposal: pending
          ? {
              id: pending.id,
              title: pending.proposal.title,
              message: pending.proposal.context,
            }
          : null,
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/manager/chat/session`,
    async (request, reply) => {
      const { id } = request.params;
      if (!service.getIssue(db, config, id)) {
        return notFound(reply, 'issue not found');
      }
      const located = await findSessionFile({
        issueId: id,
        sessionId: SessionAddress.forIssueRun(
          id,
          IssueRunKind.managerAsk,
        ).toString(),
        workspaceRoot: deps.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
      });
      if (!located) return notFound(reply, 'session file not found');
      return sendSessionNdjson(reply, located);
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      id?: unknown;
      value?: unknown;
      confirmed?: unknown;
      cancelled?: unknown;
    };
  }>(`${ROUTE_PATH}/:id/manager/ui-response`, async (request, reply) => {
    const { id } = request.params;
    if (!service.getIssue(db, config, id)) {
      return notFound(reply, 'issue not found');
    }
    const body = request.body ?? {};
    const questionId = body.id;
    if (typeof questionId !== 'string' || questionId.trim().length === 0) {
      return badRequest(reply, 'id is required');
    }
    const value = typeof body.value === 'string' ? body.value : undefined;
    const confirmed =
      typeof body.confirmed === 'boolean' ? body.confirmed : undefined;
    const cancelled =
      typeof body.cancelled === 'boolean' ? body.cancelled : undefined;
    if (
      value === undefined &&
      confirmed === undefined &&
      cancelled === undefined
    ) {
      return badRequest(reply, 'value, confirmed or cancelled is required');
    }

    const payload: UiResponsePayload = {
      id: questionId,
      ...(value !== undefined ? { value } : {}),
      ...(confirmed !== undefined ? { confirmed } : {}),
      ...(cancelled !== undefined ? { cancelled } : {}),
    };
    const askRunId = SessionAddress.forIssueRun(
      id,
      IssueRunKind.managerAsk,
    ).toString();
    const responded = deps.control.respond(askRunId, payload);
    const proposal = takePendingProposal(questionId, id);
    let iterationId: string | undefined;
    if (proposal && confirmed === true) {
      const iteration = await createProposedIteration(ctx, id, proposal.context);
      if (iteration) iterationId = iteration.id;
    }
    return { ok: true, responded, ...(iterationId ? { iterationId } : {}) };
  });
}
