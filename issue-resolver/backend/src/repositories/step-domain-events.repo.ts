import type {
  SessionNoticeEvent,
  SessionQuestionEvent,
} from '@issue-resolver/shared';
import type { Db } from '../db/client';
import { recordStepQuestion } from './step-questions.repo';
import { recordStepNotice } from './step-notices.repo';

export function recordStepDomainEvent(
  db: Db,
  stepRunId: string,
  iterationId: string | null,
  event: SessionQuestionEvent | SessionNoticeEvent,
): void {
  switch (event.type) {
    case 'question':
      recordStepQuestion(db, stepRunId, iterationId, event);
      break;
    case 'notice':
      recordStepNotice(db, stepRunId, event);
      break;
  }
}
