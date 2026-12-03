import type { Issue } from '@issue-resolver/shared';
import { isArrayWhere, isBoolean, isRecord, isString } from '../guards';
import { API_BASE, send, statusErrorMessage } from './http';

export const RepositoriesEditCode = Object.freeze({
  busy: 'busy',
  devops_active: 'devops_active',
  duplicate: 'duplicate',
  path_collision: 'path_collision',
  unknown_branch: 'unknown_branch',
  multiple_dev_servers: 'multiple_dev_servers',
} as const);
export type RepositoriesEditCode =
  (typeof RepositoriesEditCode)[keyof typeof RepositoriesEditCode];

const EDIT_CODES: readonly string[] = Object.values(RepositoriesEditCode);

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

function isIssueBody(value: unknown): value is Issue {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.title) &&
    isArrayWhere(value.repositories, isRepositoryRow)
  );
}

function isEditCode(value: unknown): value is RepositoriesEditCode {
  return isString(value) && EDIT_CODES.includes(value);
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

export async function updateIssueRepositories(
  issueId: string,
  request: UpdateIssueRepositoriesRequest,
): Promise<Issue | null> {
  const response = await send(
    `${API_BASE}/issues/${encodeURIComponent(issueId)}/repositories`,
    { method: 'PUT', json: request },
  );
  await requireOk(response);
  const data: unknown = await response.json().catch(() => null);
  return isIssueBody(data) ? data : null;
}
