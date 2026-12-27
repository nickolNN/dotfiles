import { join } from 'node:path';

export const DEFAULT_WORKSPACE_ROOT = '/workspaces';

export const DEFAULT_LOCAL_WORKSPACE_ROOT =
  '/home/agent/workspace/.issue-resolver/workspaces';

export function localWorkspaceRootFromEnv(env: NodeJS.ProcessEnv): string {
  if (env.ISSUE_RESOLVER_WORKSPACE_ROOT) {
    return env.ISSUE_RESOLVER_WORKSPACE_ROOT;
  }
  if (env.ISSUE_RESOLVER_DATA_DIR) {
    return join(env.ISSUE_RESOLVER_DATA_DIR, 'workspaces');
  }
  return DEFAULT_LOCAL_WORKSPACE_ROOT;
}

const CONTAINER_WORKSPACE_ROOT = '/workspaces';

export const containerNameFor = (issueId: string): string =>
  `issue-resolver-${issueId}`;

export const workspaceHostDirFor = (root: string, issueId: string): string =>
  `${root}/${issueId}`;

export const workspaceContainerDirFor = (issueId: string): string =>
  `${CONTAINER_WORKSPACE_ROOT}/${issueId}`;

export interface ResultArtifact {
  filename: string;
  contentType: string;
}

export const HTML_ARTIFACT: ResultArtifact = {
  filename: 'report.html',
  contentType: 'text/html',
};

export const MD_ARTIFACT: ResultArtifact = {
  filename: 'report.md',
  contentType: 'text/markdown',
};

export const ALL_RESULT_ARTIFACTS: readonly ResultArtifact[] = [
  HTML_ARTIFACT,
  MD_ARTIFACT,
];

export const iterationResultDirFor = (
  root: string,
  issueId: string,
  iterationId: string,
): string => `${root}/${issueId}/.iteration-results/${iterationId}`;