import { randomUUID } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import {
  PipelineStep,
  RepositoriesEditCode as RepositoryEditError,
  type RepositoriesEditCode as RepositoryEditErrorCode,
  StepRunStatus,
  TaskStatus,
  extractRepoNameFromUrl,
  isSessionStale,
} from '@issue-resolver/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { IssuesContext } from './context';
import { issueRepositories, issues, iterations, stepRuns } from '../../db/schema';
import { nowIso } from '../../db/rows';
import {
  devServerBootstrapConflict,
  devServerEntryConflict,
  isDevServerEntry,
  updateIssueRepositoriesRequestSchema,
} from '../../validation';
import { ROUTE_PATH } from './paths';
import { badRequest, notFound } from '../params';
import { parseBody } from '../parse-body';
import { resolveRepositoryInput } from './repository-input';
import { setDevServerExclusive } from '../../repositories/issue-repositories.repo';
import { RemoteBranchState, remoteBranchState } from '../../git/ls-remote';
import { isDevopsRunActive } from '../../workflow/run-iteration.service';
import { applyRepositories } from '../../workflow/repos-apply';
import type { RepositoryRow } from '../../workflow/repos-delta';

export { RepositoryEditError };
export type { RepositoryEditErrorCode };

const BUSY_ITERATION_STATUSES = [
  TaskStatus.running,
  TaskStatus.preparing,
  TaskStatus.pending,
];

const ACTIVE_STEP_RUN_STATUSES = [StepRunStatus.pending, StepRunStatus.running];

interface TargetRepository {
  id: string;
  repositoryUrl: string;
  baseBranch: string;
  createMr: boolean;
  bootstrapEnabled: boolean;
  devServer: boolean;
  existing: boolean;
  branchChanged: boolean;
  explicitEntry: boolean;
}

interface EditConflict {
  code: RepositoryEditErrorCode;
  error: string;
}

const BUSY_CONFLICT: EditConflict = {
  code: RepositoryEditError.busy,
  error: 'задача занята прогоном — дождитесь его окончания',
};

const DEVOPS_ACTIVE_CONFLICT: EditConflict = {
  code: RepositoryEditError.devops_active,
  error: 'DevOps-прогон уже активен — дождитесь его окончания',
};

function resolveEntryId(
  explicitEntries: TargetRepository[],
  storedEntry: { id: string } | undefined,
  targets: TargetRepository[],
): string | null {
  if (explicitEntries.length === 1) return explicitEntries[0].id;
  if (!storedEntry) return null;
  const kept = targets.find(
    (target) => target.id === storedEntry.id && target.devServer,
  );
  return kept ? kept.id : null;
}

export function conflictWithCode(
  reply: FastifyReply,
  code: RepositoryEditErrorCode,
  error: string,
): FastifyReply {
  return reply.status(409).send({ error, code });
}

export function registerIssueRepositories(ctx: IssuesContext): void {
  const { app, db, deps, service, config } = ctx;

  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>(
    `${ROUTE_PATH}/:id/repositories`,
    async (request, reply) => {
      const { id } = request.params;
      if (!service.getIssue(db, config, id)) {
        return notFound(reply, 'issue not found');
      }

      const parsed = parseBody(
        reply,
        updateIssueRepositoriesRequestSchema,
        request.body,
      );
      if (!parsed.ok) return parsed.reply;

      const hasFreshDevopsRun = (now: number): boolean =>
        db
          .select({ status: stepRuns.status, updatedAt: stepRuns.updated_at })
          .from(stepRuns)
          .where(
            and(
              eq(stepRuns.issue_id, id),
              eq(stepRuns.step, PipelineStep.devops),
              inArray(stepRuns.status, ACTIVE_STEP_RUN_STATUSES),
            ),
          )
          .all()
          .some((run) => !isSessionStale(run.updatedAt, now));

      const hasBusyIteration = (now: number): boolean =>
        db
          .select({
            status: iterations.status,
            updatedAt: iterations.updated_at,
          })
          .from(iterations)
          .where(
            and(
              eq(iterations.issue_id, id),
              inArray(iterations.status, BUSY_ITERATION_STATUSES),
            ),
          )
          .all()
          .some(
            (row) =>
              row.status !== TaskStatus.pending ||
              !isSessionStale(row.updatedAt, now),
          );

      const editConflict = (): EditConflict | null => {
        const now = Date.now();
        if (hasBusyIteration(now)) {
          return BUSY_CONFLICT;
        }
        if (isDevopsRunActive(id) || hasFreshDevopsRun(now)) {
          return DEVOPS_ACTIVE_CONFLICT;
        }
        return null;
      };

      const earlyConflict = editConflict();
      if (earlyConflict) {
        return conflictWithCode(reply, earlyConflict.code, earlyConflict.error);
      }

      const payload = parsed.data.repositories;
      const stored = db
        .select()
        .from(issueRepositories)
        .where(eq(issueRepositories.issue_id, id))
        .all();
      const storedById = new Map(stored.map((row) => [row.id, row]));

      const targets: TargetRepository[] = [];
      for (const repository of payload) {
        if (repository.id !== undefined) {
          const row = storedById.get(repository.id);
          if (!row) {
            return badRequest(
              reply,
              `repositories[].id не найден в задаче: ${repository.id}`,
            );
          }
          if (
            repository.repository_url !== undefined &&
            repository.repository_url !== row.repository_url
          ) {
            return badRequest(
              reply,
              'repositories[].repository_url нельзя изменить у существующей строки',
            );
          }
          if (
            row.dev_server &&
            repository.dev_server === undefined &&
            repository.bootstrap_enabled === false
          ) {
            return badRequest(
              reply,
              'нельзя выключить bootstrap у точки входа dev-сервера: без инструкции DevOps-агент не создаст DEV_SERVER.sh — сначала снимите точку входа',
            );
          }
          const baseBranch = repository.base_branch ?? row.branch_name;
          const devServer = repository.dev_server ?? row.dev_server;
          const bootstrapEnabled =
            repository.bootstrap_enabled ?? row.bootstrap_enabled;
          const gateConflict = devServerBootstrapConflict({
            dev_server: devServer,
            bootstrap_enabled: bootstrapEnabled,
          });
          if (gateConflict) {
            return badRequest(reply, gateConflict);
          }
          targets.push({
            id: row.id,
            repositoryUrl: row.repository_url,
            baseBranch,
            createMr: repository.create_mr ?? row.create_mr,
            bootstrapEnabled,
            devServer,
            existing: true,
            branchChanged: baseBranch !== row.branch_name,
            explicitEntry: isDevServerEntry(repository),
          });
          continue;
        }

        const resolved = resolveRepositoryInput(db, repository);
        if (!resolved) {
          return badRequest(reply, 'repository not found');
        }
        const repositoryUrl = resolved.repositoryUrl;
        const baseBranch = resolved.baseBranch;
        if (!repositoryUrl) {
          return badRequest(reply, 'repository_url обязателен для новой строки');
        }
        if (!baseBranch) {
          return badRequest(reply, 'base_branch обязателен для новой строки');
        }
        targets.push({
          id: randomUUID(),
          repositoryUrl,
          baseBranch,
          createMr: repository.create_mr ?? false,
          bootstrapEnabled: repository.bootstrap_enabled ?? true,
          devServer: repository.dev_server === true,
          existing: false,
          branchChanged: false,
          explicitEntry: isDevServerEntry(repository),
        });
      }

      const explicitEntries = targets.filter((target) => target.explicitEntry);
      const entryConflict = devServerEntryConflict(payload);
      if (entryConflict) {
        return conflictWithCode(
          reply,
          RepositoryEditError.multiple_dev_servers,
          entryConflict,
        );
      }
      const storedEntry = stored.find((row) => row.dev_server);
      const entryId = resolveEntryId(explicitEntries, storedEntry, targets);

      const seenKeys = new Set<string>();
      for (const target of targets) {
        const key = `${target.repositoryUrl}\u0000${target.baseBranch}`;
        if (seenKeys.has(key)) {
          return conflictWithCode(
            reply,
            RepositoryEditError.duplicate,
            `репозиторий уже в списке: ${target.repositoryUrl} ${target.baseBranch}`,
          );
        }
        seenKeys.add(key);
      }

      const seenNames = new Map<string, string>();
      for (const target of targets) {
        const name = extractRepoNameFromUrl(target.repositoryUrl);
        if (name.length === 0) {
          return badRequest(
            reply,
            `не удалось определить имя каталога репозитория: ${target.repositoryUrl}`,
          );
        }
        const other = seenNames.get(name);
        if (other !== undefined) {
          return conflictWithCode(
            reply,
            RepositoryEditError.path_collision,
            `каталог ${name} уже занят другим репозиторием: ${other}`,
          );
        }
        seenNames.set(name, target.repositoryUrl);
      }

      for (const target of targets) {
        if (target.existing && !target.branchChanged) continue;
        const state = await remoteBranchState(target.repositoryUrl, target.baseBranch);
        if (state === RemoteBranchState.missing) {
          return conflictWithCode(
            reply,
            RepositoryEditError.unknown_branch,
            `ветка ${target.baseBranch} не найдена в ${target.repositoryUrl}`,
          );
        }
      }

      const payloadIds = new Set(targets.map((target) => target.id));
      const removedIds = stored
        .filter((row) => !payloadIds.has(row.id))
        .map((row) => row.id);
      const before: RepositoryRow[] = stored.map((row) => ({
        id: row.id,
        repository_url: row.repository_url,
        base_branch: row.branch_name,
        bootstrap_enabled: row.bootstrap_enabled,
        dev_server: row.dev_server,
      }));
      const now = nowIso();

      const lateConflict = editConflict();
      if (lateConflict) {
        return conflictWithCode(reply, lateConflict.code, lateConflict.error);
      }

      db.transaction((tx) => {
        if (removedIds.length > 0) {
          tx.delete(issueRepositories)
            .where(inArray(issueRepositories.id, removedIds))
            .run();
        }

        for (const target of targets) {
          if (target.existing) {
            tx.update(issueRepositories)
              .set({
                repository_url: target.repositoryUrl,
                branch_name: target.baseBranch,
                create_mr: target.createMr,
                bootstrap_enabled: target.bootstrapEnabled,
                updated_at: now,
              })
              .where(eq(issueRepositories.id, target.id))
              .run();
            continue;
          }
          tx.insert(issueRepositories)
            .values({
              id: target.id,
              issue_id: id,
              repository_url: target.repositoryUrl,
              branch_name: target.baseBranch,
              create_mr: target.createMr,
              bootstrap_enabled: target.bootstrapEnabled,
              dev_server: false,
              created_at: now,
              updated_at: now,
            })
            .run();
        }

        if (entryId !== (storedEntry?.id ?? null)) {
          setDevServerExclusive(tx, id, entryId, now);
        }

        tx.update(issues)
          .set({ updated_at: now })
          .where(eq(issues.id, id))
          .run();
      });

      void applyRepositories(db, deps, { issueId: id, before }).catch((error) =>
        console.error('repositories apply failed', { issueId: id, error }),
      );

      return service.getIssue(db, config, id);
    },
  );
}
