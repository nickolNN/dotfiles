import {
  IssueRunKind,
  RunState,
  SessionAddress,
} from '@issue-resolver/shared';
import type { IssuesContext } from './context';
import {
  getLatestDevopsRun,
  getLatestSyntheticDevopsRun,
  getStepRunWithLog,
  previousDevopsSessionId,
} from '../../repositories/step-runs.repo';
import { findSessionFile } from '../../pi/session-file';
import {
  isDevopsRunActive,
  isWorkspacePreparing,
  runDevopsAgent,
} from '../../workflow/run-iteration.service';
import { ROUTE_PATH } from './paths';
import { badRequest, conflict, notFound } from '../params';
import {
  abortStaleRun,
  runStatusPayload,
  statusFromRun,
  syntheticDevopsNotice,
} from './latest-run';

export function registerIssueDevops(ctx: IssuesContext): void {
  const { app, db, deps, service, config } = ctx;

  app.post<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/devops`,
    async (request, reply) => {
      const { id } = request.params;
      const issue = service.getIssue(db, config, id);
      if (!issue) {
        return notFound(reply, 'issue not found');
      }

      const devopsFactory = deps.devopsFactory;
      if (!devopsFactory) {
        return badRequest(reply, 'devops factory not configured');
      }

      if (isDevopsRunActive(id)) {
        return conflict(reply, 'devops run already active');
      }

      if (isWorkspacePreparing(id)) {
        return conflict(reply, 'workspace preparation in progress');
      }

      const devopsRunId = SessionAddress.forIssueRun(
        id,
        IssueRunKind.devops,
      ).toString();

      void runDevopsAgent({ ...deps, db, devopsFactory }, {
        issueId: id,
        repositories: issue.repositories ?? [],
        trigger: 'manual',
      }).catch((error) =>
        console.error('devops run failed', { issueId: id, error }),
      );

      return reply.code(202).send({ ok: true, devopsRunId });
    },
  );

  app.get<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/devops/status`,
    async (request, reply) => {
      const { id } = request.params;
      if (!service.getIssue(db, config, id)) {
        return notFound(reply, 'issue not found');
      }

      const run = await getLatestDevopsRun(db, id);
      const active = isDevopsRunActive(id);
      await abortStaleRun(db, run, {
        label: IssueRunKind.devops,
        active,
        now: Date.now(),
      });
      const status = statusFromRun(run, active) ?? RunState.idle;
      const notice = syntheticDevopsNotice(
        await getLatestSyntheticDevopsRun(db, id),
      );

      return {
        status,
        ...runStatusPayload(run),
        ...(notice ? { notice } : {}),
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    `${ROUTE_PATH}/:id/devops/run`,
    async (request, reply) => {
      const { id } = request.params;
      if (!service.getIssue(db, config, id)) {
        return notFound(reply, 'issue not found');
      }
      const run = await getLatestDevopsRun(db, id);
      if (!run) {
        return notFound(reply, 'devops run not found');
      }
      await abortStaleRun(db, run, {
        label: IssueRunKind.devops,
        active: isDevopsRunActive(id),
        now: Date.now(),
      });
      const withLog = await getStepRunWithLog(db, run.id);
      if (!withLog) {
        return notFound(reply, 'devops run not found');
      }
      const workspaceRoot = deps.workspaceRoot;
      const located = await findSessionFile({
        issueId: id,
        sessionId: withLog.sessionId ?? undefined,
        workspaceRoot,
      });
      if (!located) {
        withLog.sessionId = await previousDevopsSessionId(
          db,
          id,
          run.id,
          workspaceRoot,
        );
      }
      return withLog;
    },
  );
}
