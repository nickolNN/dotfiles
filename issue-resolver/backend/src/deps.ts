import { join } from 'node:path';
import Dockerode from 'dockerode';
import { PipelineStep } from '@issue-resolver/shared';
import type { AppDeps } from './app';
import { DockerodeContainerController } from './docker/controller';
import { LocalContainerController } from './docker/local-controller';
import { GitCliService, originalsRootFromEnv } from './git/service';
import { HttpJiraClient } from './jira/client';
import { modelSourceFromEnv } from './models/source';
import { RpcPiRunner } from './pi/rpc-runner';
import { InMemoryStepSessionRegistry } from './pi/session-registry';
import { HttpMrClient } from './pr/mr';
import { PiDevOpsAgent } from './workflow/devops';
import type { DevOpsFactory } from './workflow/engine';
import {
  DEVOPS_TIMEOUT_ENV,
  LEGACY_DEVOPS_TIMEOUT_ENV,
  resolveDevOpsTimeoutMs,
} from './workflow/timeout';
import { DEFAULT_WORKSPACE_ROOT } from './workspace/paths';

const DEFAULT_DOCKER_SOCKET = '/var/run/docker.sock';

export function devOpsFactoryFor(
  pi: RpcPiRunner,
  defaultTimeoutMs: number,
): DevOpsFactory {
  return ({
    containerName,
    hostWorkspaceDir,
    issueId,
    iterationId,
    stepRunId,
    registry,
    tagInstructions,
    cachedInstructions,
    reposNames,
    reposRequireDevServer,
    reposInstructions,
    model,
    thinkingLevel,
    timeoutMs,
    onStdout,
    onStderr,
    onEvent,
  }) =>
    new PiDevOpsAgent({
      pi,
      containerName,
      hostWorkspaceDir,
      issueId,
      iterationId,
      stepRunId,
      registry,
      tagInstructions,
      cachedInstructions,
      reposNames,
      reposRequireDevServer,
      reposInstructions,
      model,
      thinkingLevel,
      timeoutMs: timeoutMs ?? defaultTimeoutMs,
      onStdout,
      onStderr,
      onEvent,
    });
}

const DEFAULT_LOCAL_WORKSPACE_ROOT =
  '/home/agent/workspace/.issue-resolver/workspaces';

export function buildDepsFromEnv(env: NodeJS.ProcessEnv): AppDeps {
  if (env.ISSUE_RESOLVER_USE_REAL === '1') {
    const docker = new Dockerode({
      socketPath: env.DOCKER_SOCKET || DEFAULT_DOCKER_SOCKET,
    });
    const pi = new RpcPiRunner();
    const devopsTimeoutMs = resolveDevOpsTimeoutMs(
      env[DEVOPS_TIMEOUT_ENV] ?? env[LEGACY_DEVOPS_TIMEOUT_ENV],
    );

    return {
      container: new DockerodeContainerController(docker),
      git: new GitCliService(originalsRootFromEnv(env)),
      pi,
      mr: new HttpMrClient(env.MR_TOKEN || '', {
        bitbucket: env.BITBUCKET_TOKEN || '',
        github: env.GITHUB_TOKEN || '',
        gitlab: env.GITLAB_TOKEN || '',
      }),
      jira: new HttpJiraClient(env.JIRA_BASE_URL || '', env.JIRA_TOKEN || ''),
      control: new InMemoryStepSessionRegistry(),
      devopsFactory: devOpsFactoryFor(pi, devopsTimeoutMs),
      retroPi: new RpcPiRunner(PipelineStep.resolve, 'local'),
      modelSource: modelSourceFromEnv(env),
      devopsTimeoutMs,
      local: false,
      workspaceRoot:
        env.ISSUE_RESOLVER_WORKSPACE_ROOT ||
        (env.ISSUE_RESOLVER_DATA_DIR
          ? join(env.ISSUE_RESOLVER_DATA_DIR, 'workspaces')
          : DEFAULT_WORKSPACE_ROOT),
    };
  }

  const pi = new RpcPiRunner(PipelineStep.resolve, 'local');
  const devopsTimeoutMs = resolveDevOpsTimeoutMs(
    env[DEVOPS_TIMEOUT_ENV] ?? env[LEGACY_DEVOPS_TIMEOUT_ENV],
  );
  return {
    container: new LocalContainerController(),
    git: new GitCliService(originalsRootFromEnv(env)),
    pi,
    mr: new HttpMrClient(env.MR_TOKEN || '', {
      bitbucket: env.BITBUCKET_TOKEN || '',
      github: env.GITHUB_TOKEN || '',
      gitlab: env.GITLAB_TOKEN || '',
    }),
    jira: new HttpJiraClient(env.JIRA_BASE_URL || '', env.JIRA_TOKEN || ''),
    control: new InMemoryStepSessionRegistry(),
    devopsFactory: devOpsFactoryFor(pi, devopsTimeoutMs),
    modelSource: modelSourceFromEnv(env),
    devopsTimeoutMs,
    workspaceRoot:
      env.ISSUE_RESOLVER_WORKSPACE_ROOT ||
      (env.ISSUE_RESOLVER_DATA_DIR
        ? join(env.ISSUE_RESOLVER_DATA_DIR, 'workspaces')
        : DEFAULT_LOCAL_WORKSPACE_ROOT),
    local: true,
  };
}