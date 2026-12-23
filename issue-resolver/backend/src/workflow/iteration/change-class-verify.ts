import type { ChangeClass } from '@issue-resolver/shared';
import type { GitService } from '../../git/types';
import {
  classifyChoice,
  classifierTargetFromEnv,
} from '../../models/classifier';

const CHANGE_CLASS_CRITERIA: Record<string, string> = {
  none: 'No tracked files changed; the working tree is clean.',
  docs: 'Only documentation or prose files changed (README, docs, comments).',
  code: 'Source code, tests, configuration, or build files changed.',
};

const MIN_CONFIDENCE = 0.8;

export async function verifyResolveChangeClass(
  git: GitService,
  repoPaths: string[],
  reported: ChangeClass | null,
): Promise<string | null> {
  if (reported === null) return null;
  const target = classifierTargetFromEnv();
  if (target === null) return null;
  const digests = await git.changeDigest(repoPaths).catch(() => []);
  if (digests.length === 0) return null;
  const state = {
    changes: digests.map((digest) => ({
      repo: digest.repoPath,
      changedFiles: digest.changedFiles,
      diffSummary: digest.diffSummary,
      omittedFiles: digest.omittedFiles,
    })),
  };
  const answer = await classifyChoice(target, state, {
    instructions:
      'Classify this change set by what actually changed in the tracked files.',
    criteria: CHANGE_CLASS_CRITERIA,
  });
  if (answer === null) return null;
  if (answer.choice === reported) return null;
  if (answer.confidence < MIN_CONFIDENCE) return null;
  const confidence = answer.confidence.toFixed(2);
  return (
    `resolve указал changeClass=${reported}, но классификатор по диффу ` +
    `определил ${answer.choice} (уверенность ${confidence}). Пропуск ` +
    'последующих шагов опирается на самоотчёт — проверьте класс изменения.'
  );
}