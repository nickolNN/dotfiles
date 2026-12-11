import {
  DelegatedChildStatus,
  type DelegatedChildState,
  type DelegationProgress,
} from '@issue-resolver/shared';
import { formatTokens } from '../../lib/format';

const GLYPH: Record<DelegatedChildState['status'], string> = {
  pending: '·',
  running: '◐',
  completed: '✓',
  failed: '✗',
  aborted: '⊘',
};

const COLOR: Record<DelegatedChildState['status'], string> = {
  pending: '#00FF41',
  running: '#00B4FF',
  completed: '#00FF41',
  failed: '#FF0033',
  aborted: '#FFB000',
};

const LABEL: Record<DelegatedChildState['status'], string> = {
  pending: 'ожидает запуска',
  running: 'работает',
  completed: 'готово',
  failed: 'сбой',
  aborted: 'прерван',
};

const MODE_LABEL: Record<string, string> = {
  single: 'один ребёнок',
  parallel: 'параллельно',
  chain: 'цепочка',
};

function summary(child: DelegatedChildState): string {
  const tokens = formatTokens(child.outputTokens);
  return `${child.turns} × ${tokens} tok`;
}

export default function DelegationBlock({
  delegation,
}: {
  delegation: DelegationProgress;
}) {
  const done = delegation.children.filter(
    (child) =>
      child.status !== DelegatedChildStatus.pending &&
      child.status !== DelegatedChildStatus.running,
  ).length;
  const mode = delegation.mode ? MODE_LABEL[delegation.mode] : '';

  return (
    <div
      data-testid="delegation-block"
      className="session-delegation border-l-2 border-[#00B4FF]/60 px-2 py-1 text-[11px]"
    >
      <div data-testid="delegation-summary" className="text-[#00B4FF]">
        ↳ субагенты {done}/{delegation.children.length}
        {mode ? ` · ${mode}` : ''}
      </div>
      <ul className="mt-1 flex flex-col gap-1">
        {delegation.children.map((child, index) => (
          <li
            key={`${child.agent}-${index}`}
            data-testid="delegation-child"
            data-status={child.status}
            className="text-[#00FF41]/80"
          >
            <span
              aria-hidden="true"
              className="mr-1"
              style={{ color: COLOR[child.status] }}
            >
              {GLYPH[child.status]}
            </span>
            <span
              className="font-medium"
              style={{ color: COLOR[child.status] }}
              title={child.task}
            >
              {child.agent}
            </span>
            <span className="ml-1 text-[#00FF41]/50">
              {LABEL[child.status]} · {summary(child)}
              {child.model ? ` · ${child.model}` : ''}
            </span>
            {child.lastText && (
              <div
                data-testid="delegation-child-text"
                className="truncate text-[#00FF41]/60"
                title={child.lastText}
              >
                {child.lastText}
              </div>
            )}
          </li>
        ))}
      </ul>
      {delegation.dropped > 0 && (
        <div data-testid="delegation-dropped" className="mt-1 text-[#FFB000]">
          ещё {delegation.dropped} не показаны
        </div>
      )}
    </div>
  );
}
