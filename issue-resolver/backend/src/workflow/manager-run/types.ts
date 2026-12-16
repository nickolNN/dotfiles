import type { StepRunStatus, ThinkingLevel } from '@issue-resolver/shared';
import type { Db } from '../../db/client';
import type { IterationRunDeps } from '../service-contracts';
import type { EngineReportDoc } from '../iteration-report-engine';
import type { ManagerRunSession } from './step-session';

export type ManagerRunDeps = Pick<
  IterationRunDeps,
  'pi' | 'sse' | 'control' | 'workspaceRoot'
> & {
  db: Db;
};

export interface RunManagerAgentInput {
  issueId: string;
  containerName: string;
  hostDir: string;
  issueTitle: string;
  description: string;
  repoPaths: string[];
  iterationId?: string;
  iterationNumber?: number;
  iterationStatus?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  trigger?: 'post-iteration' | 'manual';
  origin?: string | null;
}

export interface ManagerRunState {
  status: StepRunStatus;
  failure: unknown;
  observedModel?: string;
  anchorPath: string | null;
  doc: EngineReportDoc | null;
}

export interface ManagerRunContext {
  session: ManagerRunSession;
  stepRunId: string;
  startedAt: number;
  state: ManagerRunState;
}