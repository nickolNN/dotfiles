import type { Db } from '../db/client';
import {
  appendStepRunEvent,
  createStepOutput,
  createStepRun,
  updateStepRun,
} from '../repositories/step-runs.repo';
import {
  getRepositoryByUrl,
  getRepositoryTestCredentials,
  updateRepositoryRunInstructions,
} from '../repositories/repositories.repo';
import {
  getIssueRepositoryInstructions,
  setIssueRepositoryRunInstructions,
} from '../repositories/issue-repositories.repo';
import { RunInstructionsStatus } from '@issue-resolver/shared';
import type { StepRunStore } from './iteration/contracts';
import type { RunInstructionsPort } from './prepare-workspace';

export function dbStepRunStore(db: Db): StepRunStore {
  return {
    createStepRun: (input) => createStepRun(db, input),
    updateStepRun: (id, patch) => updateStepRun(db, id, patch),
    appendStepRunEvent: (id, event) => appendStepRunEvent(db, id, event),
    createStepOutput: (input) => createStepOutput(db, input),
  };
}

function writeInstructions(
  db: Db,
  issueRepositoryId: string,
  instructions: string | null,
  status: RunInstructionsStatus,
): void {
  const row = getIssueRepositoryInstructions(db, issueRepositoryId);
  if (
    !setIssueRepositoryRunInstructions(db, issueRepositoryId, {
      instructions,
      status,
    })
  ) {
    console.warn(
      `run instructions not saved: no issue repository ${JSON.stringify(issueRepositoryId)}`,
    );
    return;
  }
  if (row) {
    updateRepositoryRunInstructions(db, row.repository_url, {
      instructions,
      status,
    });
  }
}

export function dbRunInstructionsStore(db: Db): RunInstructionsPort {
  return {
    getStatus: (issueRepositoryId) => {
      const row = getIssueRepositoryInstructions(db, issueRepositoryId);
      if (!row) return undefined;
      if (row.run_instructions_status !== RunInstructionsStatus.unknown) {
        return row.run_instructions_status;
      }
      return getRepositoryByUrl(db, row.repository_url)?.runInstructionsStatus;
    },
    getInstructions: (issueRepositoryId) => {
      const row = getIssueRepositoryInstructions(db, issueRepositoryId);
      if (!row) return null;
      if (row.run_instructions) return row.run_instructions;
      return getRepositoryByUrl(db, row.repository_url)?.runInstructions ?? null;
    },
    getCredentials: (repoUrl) => getRepositoryTestCredentials(db, repoUrl),
    saveGenerated: (issueRepositoryId, instructions) =>
      writeInstructions(
        db,
        issueRepositoryId,
        instructions,
        RunInstructionsStatus.generated,
      ),
    saveFailed: (issueRepositoryId) =>
      writeInstructions(db, issueRepositoryId, null, RunInstructionsStatus.failed),
  };
}
