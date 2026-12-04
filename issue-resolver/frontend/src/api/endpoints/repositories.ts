import { REPOSITORIES_EDIT_CODES, RepositoriesEditCode } from '@issue-resolver/shared';
import type { Issue } from '@issue-resolver/shared';
import { isArrayWhere, isBoolean, isRecord, isString } from '../guards';
import { API_BASE, send, statusErrorMessage } from './http';

export interface IssueRepositoriesInput {
  id?: string;
  repo_id?: string;
  repository_url?: string;
  base_branch?: string;
  bootstrap_enabled?: boolean;
  dev_server?: boolean;
  create_mr?: boolean;
}

export interface UpdateIssueRepositoriesRequest {
  repositories: IssueRepositoriesInput[];
}

export class UpdateIssueRepositoriesError extends Error {
  readonly code: RepositoriesEditCode | null;
  readonly status: number;

  constructor(
    message: string,
    code: RepositoriesEditCode | null,
    status: number,
  ) {
    super(message);
    this.name = 'UpdateIssueRepositoriesError';
    this.code = code;
    this.status = status;
  }
}

function isRepositoryRow(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.repository_url) &&
    isString(value.branch_name) &&
    isBoolean(value.create_mr) &&
    isBoolean(value.bootstrap_enabled)
  );
}

const ISSUE_BODY_CHECKS: ReadonlyArray<
  readonly [keyof Issue, (value: unknown) => boolean]
> = [
  ['id', isString],
  ['title', isString],
  ['repositories', (value: unknown) => isArrayWhere(value, isRepositoryRow)],
];

function isIssueBody(value: unknown): value is Issue {
  return (
    isRecord(value) &&
    ISSUE_BODY_CHECKS.every(([field, check]) => check(value[field]))
  );
}

function malformedIssueField(value: unknown): string {
  if (!isRecord(value)) return 'issue';
  return ISSUE_BODY_CHECKS.find(([field, check]) => !check(value[field]))
    ?.[0] ?? 'issue';
}

function isEditCode(value: unknown): value is RepositoriesEditCode {
  return (
    isString(value) && REPOSITORIES_EDIT_CODES.some((code) => code === value)
  );
}

async function requireOk(response: Response): Promise<void> {
  if (response.ok) return;
  const data: unknown = await response.json().catch(() => null);
  const message =
    isRecord(data) && isString(data.error) && data.error
      ? data.error
      : statusErrorMessage(response);
  const code = isRecord(data) && isEditCode(data.code) ? data.code : null;
  throw new UpdateIssueRepositoriesError(message, code, response.status);
}

export type UpdateIssueRepositoriesResult =
  | { state: 'valid'; issue: Issue }
  | { state: 'absent' }
  | { state: 'malformed'; field: string };

function parseIssueBody(data: unknown): UpdateIssueRepositoriesResult {
  if (data === null) return { state: 'absent' };
  if (isIssueBody(data)) return { state: 'valid', issue: data };
  return { state: 'malformed', field: malformedIssueField(data) };
}

export async function updateIssueRepositories(
  issueId: string,
  request: UpdateIssueRepositoriesRequest,
): Promise<UpdateIssueRepositoriesResult> {
  const response = await send(
    `${API_BASE}/issues/${encodeURIComponent(issueId)}/repositories`,
    { method: 'PUT', json: request },
  );
  await requireOk(response);
  return parseIssueBody(await response.json().catch(() => null));
}
