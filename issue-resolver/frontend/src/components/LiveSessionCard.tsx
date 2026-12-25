import type { PiLiveEvent, PiSessionFileEntry, SessionStats } from '@issue-resolver/shared';
import AutoScrollBox from './AutoScrollBox';
import SessionStatsBar from './SessionStatsBar';
import SessionView from './SessionView';

const LIVE_CLASS = 'h-[300px] overflow-auto p-2';

interface LiveSessionCardProps {
  entries?: readonly PiSessionFileEntry[];
  events?: readonly PiLiveEvent[];
  stats: SessionStats | null;
  running: boolean;
  startedAt?: string | null;
  className?: string;
  emptyMessage?: string;
  sessionTestId?: string;
}

export default function LiveSessionCard({
  entries,
  events,
  stats,
  running,
  startedAt,
  className,
  emptyMessage,
  sessionTestId,
}: LiveSessionCardProps) {
  const view = (
    <SessionView
      entries={entries}
      events={events}
      stats={stats}
      running={running}
      startedAt={startedAt}
      showFooter={false}
      hideWorking
      emptyMessage={emptyMessage}
    />
  );
  return (
    <div className="mt-2 border border-[#008F11] bg-[#000200]">
      <AutoScrollBox
        scrollKey={(events?.length ?? 0) + (entries?.length ?? 0)}
        className={className ?? LIVE_CLASS}
        footerClassName="border-t border-[#008F11] bg-[#000200] pr-16"
        footer={
          <SessionStatsBar
            entries={entries}
            events={events}
            stats={stats}
            running={running}
            startedAt={startedAt}
            showWorking
            className="px-2 py-1"
          />
        }
      >
        {sessionTestId === undefined ? (
          view
        ) : (
          <div data-testid={sessionTestId}>{view}</div>
        )}
      </AutoScrollBox>
    </div>
  );
}