import { readTextFileOrNullAsync } from '../util/files';
import { join } from 'node:path';
import { REFINED_PLAN_CHAR_LIMIT } from '@issue-resolver/shared';

const LINE_REF = /(?:^|[\s(`'"[\]])((?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|css|scss|py|go|rb|vue|json|md|ya?ml)):(\d+)(?:-\d+)?/;

const HEADING = /^#{1,6}[ \t]+(.+?)[ \t]*$/gm;

const MIN_EXCERPT = Math.floor(REFINED_PLAN_CHAR_LIMIT / 2);

const OMITTED_SHOWN = 8;

export function planShapeWarnings(plan: string | null): string[] {
  if (plan === null) {
    return [
      'plan.md отсутствует — исполнитель получит только summary, брифа нет.',
    ];
  }
  const match = LINE_REF.exec(plan);
  if (!match) return [];
  return [
    `plan.md ссылается на строки (${match[1]}:${match[2]}) — правку проектирует исполнитель, бриф описывает поведение; ссылка на строку устареет после первого же изменения.`,
  ];
}

function headingsOf(plan: string): { at: number; title: string }[] {
  return [...plan.matchAll(HEADING)].map((match) => ({
    at: match.index ?? 0,
    title: match[1].trim(),
  }));
}

function excerptNote(omitted: string[]): string {
  const listed = omitted
    .slice(0, OMITTED_SHOWN)
    .map((title) => `«${title}»`)
    .join(', ');
  const rest =
    omitted.length > OMITTED_SHOWN
      ? ` and ${omitted.length - OMITTED_SHOWN} more`
      : '';
  const sections = listed === '' ? 'the rest of the document' : `${listed}${rest}`;
  return [
    `[The excerpt ends here — plan.md continues with ${sections}.`,
    'plan.md at the working-folder root holds the full brief: read it before starting,',
    'the acceptance criteria and the risks may live past the excerpt.]',
  ].join('\n');
}

function cutPlan(
  plan: string,
  headings: { at: number; title: string }[],
): { text: string; omitted: string[] } {
  const boundary = headings
    .filter((heading) => heading.at >= MIN_EXCERPT && heading.at <= REFINED_PLAN_CHAR_LIMIT)
    .at(-1)?.at;
  if (boundary === undefined) {
    return {
      text: plan.slice(0, REFINED_PLAN_CHAR_LIMIT),
      omitted: headings
        .filter((heading) => heading.at > REFINED_PLAN_CHAR_LIMIT)
        .map((heading) => heading.title),
    };
  }
  return {
    text: plan.slice(0, boundary).trimEnd(),
    omitted: headings
      .filter((heading) => heading.at >= boundary)
      .map((heading) => heading.title),
  };
}

export type ExpandedPlan = {
  text: string;
  truncated: boolean;
  omitted: string[];
};

export async function readExpandedPlan(
  dir: string,
): Promise<ExpandedPlan | null> {
  const trimmed = (await readTextFileOrNullAsync(join(dir, 'plan.md')))?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= REFINED_PLAN_CHAR_LIMIT) {
    return { text: trimmed, truncated: false, omitted: [] };
  }
  const headings = headingsOf(trimmed);
  const { text, omitted } = cutPlan(trimmed, headings);
  return { text: `${text}\n${excerptNote(omitted)}`, truncated: true, omitted };
}
