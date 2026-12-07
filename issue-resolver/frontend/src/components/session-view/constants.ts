import { CompactionReason, SummarizationRetrySource } from '@issue-resolver/shared';

export const DEFAULT_EMPTY_MESSAGE = 'Событий сессии пока нет.';

export const THINKING_PREVIEW_CHARS = 80;
export const THINKING_BOUNDED_CHARS = 960;

export const MS_PER_SECOND = 1000;
export const SECONDS_PER_MINUTE = 60;

export const SUMMARIZATION_SOURCE_LABELS: Record<
  SummarizationRetrySource,
  string
> = {
  [SummarizationRetrySource.compaction]: 'компакция',
  [SummarizationRetrySource.branchSummary]: 'резюме ветки',
};

export const COMPACTION_REASON_LABELS: Record<CompactionReason, string> = {
  [CompactionReason.manual]: 'вручную',
  [CompactionReason.threshold]: 'порог',
  [CompactionReason.overflow]: 'переполнение',
};
