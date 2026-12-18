import { useMemo } from 'react';
import type {
  SessionSpeed,
  SessionStats,
  SessionUsage,
} from '@issue-resolver/shared';
import type { SessionEvent } from '../api/session-events';
import { formatAvgSpeed, formatInstantSpeed, formatTokens } from '../lib/format';
import { formatDuration, useNow } from '../lib/time';
import CacheIcon from './icons/CacheIcon';
import TokenDownIcon from './icons/TokenDownIcon';
import TokenUpIcon from './icons/TokenUpIcon';
import AnsiText, { parseAnsi } from './session-view/AnsiText';
import { analyzeEvents } from './session-view/analyze';
import {
  phaseLabel,
  workingElapsedMs,
  workingPhase,
} from './session-view/phase';

const SPEED_STATUS_KEY = 'tokenSpeed';

interface LiveUsage {
  usage: SessionUsage;
  speed?: SessionSpeed;
}

interface StatusEntry {
  key: string;
  text: string;
}

export interface FooterData {
  model: string | null;
  percent: number | null;
  input: number;
  output: number;
  cached: number;
  tokensPerSecond: number | null;
  avgTokensPerSecond: number | null;
  toolCalls?: number;
}

interface SessionStatsBarProps {
  events: SessionEvent[];
  stats?: SessionStats | null;
  statuses?: StatusEntry[];
  className?: string;
  running?: boolean;
  startedAt?: string | null;
  showWorking?: boolean;
}

export default function SessionStatsBar({
  events,
  stats,
  statuses,
  className,
  running = false,
  startedAt = null,
  showWorking = false,
}: SessionStatsBarProps) {
  const footer = useMemo(() => resolveFooter(events, stats), [events, stats]);
  const analyzed = useMemo(
    () => (showWorking ? analyzeEvents(events) : null),
    [showWorking, events],
  );
  const working = showWorking && running;
  const now = useNow(working);
  const statusList = statuses ?? analyzed?.info.statuses ?? [];
  const speedStatus =
    statusList.find((status) => status.key === SPEED_STATUS_KEY) ?? null;
  const otherStatuses = statusList.filter(
    (status) => status.key !== SPEED_STATUS_KEY,
  );
  const phase =
    working && analyzed
      ? workingPhase(
          analyzed.visible,
          analyzed.resultByCallId,
          analyzed.liveThinking !== null,
          analyzed.liveText !== null,
        )
      : null;
  const elapsedMs = working ? workingElapsedMs(now, startedAt) : null;

  if (!footer && statusList.length === 0 && !working) return null;

  return (
    <div
      data-testid="session-stats"
      className={`session-stats${className ? ` ${className}` : ''}`}
    >
      <div className="session-stats-line">
        {working && phase && (
          <>
            <span
              data-testid="session-working"
              data-phase={phase.kind}
              className="inline-flex items-center gap-1 text-[#00FF41]/60"
            >
              <span aria-hidden="true" className="animate-pulse-subtle">
                ◐
              </span>
              <span data-testid="session-working-phase">
                {phaseLabel(phase)}
                <span className="animate-pulse-subtle">…</span>
              </span>
              {elapsedMs !== null && (
                <>
                  <span className="session-stats-sep">·</span>
                  <span
                    data-testid="session-working-elapsed"
                    className="text-[#00FF41]/40"
                  >
                    {formatDuration(elapsedMs)}
                  </span>
                </>
              )}
            </span>
            {(footer !== null || speedStatus !== null) && (
              <span className="session-stats-sep">·</span>
            )}
          </>
        )}
        {footer && <FooterStats footer={footer} speedStatus={speedStatus} />}
        {!footer && speedStatus && <SpeedResult status={speedStatus} />}
      </div>
      {otherStatuses.length > 0 && (
        <div className="session-stats-line">
          {otherStatuses.map((status) => (
            <span
              key={status.key}
              data-testid={`session-status-${status.key}`}
              className="border border-[#008F11] px-1"
            >
              {status.key}: <AnsiText text={status.text} />
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function SpeedResult({ status }: { status: StatusEntry }) {
  return (
    <span data-testid={`session-status-${status.key}`}>
      <SpeedValue text={status.text} />
    </span>
  );
}

function SpeedValue({ text }: { text: string }) {
  const segments = parseAnsi(text);
  const measurement = segments.find((segment) =>
    /[\d.]+\s*tok\/s/.test(segment.text),
  );
  if (measurement) {
    const value = measurement.text.match(/([\d.]+)\s*tok\/s/);
    return <span style={measurement.style}>{value?.[1]} t/s</span>;
  }
  const plain = segments
    .map((segment) => segment.text)
    .join('')
    .replace(/\u200b/g, '')
    .trim();
  return <>{plain.includes('--') ? '--' : plain}</>;
}

function FooterStats({
  footer,
  speedStatus,
}: {
  footer: FooterData;
  speedStatus: StatusEntry | null;
}) {
  const { model, percent, input, output, cached, tokensPerSecond, avgTokensPerSecond } =
    footer;
  const showSpeed =
    tokensPerSecond !== null ||
    avgTokensPerSecond !== null ||
    speedStatus !== null;

  return (
    <>
      {model !== null && (
        <>
          <span>{model}</span>
          <span className="session-stats-sep">·</span>
        </>
      )}
      <span className="inline-flex items-baseline gap-1">
        {percent !== null && <span>CTX {Math.round(percent)}%</span>}
        <span
          data-testid="session-token-in"
          className="inline-flex items-baseline gap-0.5"
        >
          <TokenUpIcon />
          {formatTokens(input)}
        </span>
        <span
          data-testid="session-token-out"
          className="inline-flex items-baseline gap-0.5"
        >
          <TokenDownIcon />
          {formatTokens(output)}
        </span>
        <span
          data-testid="session-token-cache"
          className="inline-flex items-baseline gap-0.5"
        >
          <CacheIcon />
          {formatTokens(cached)}
        </span>
      </span>
      {showSpeed && (
        <>
          <span className="session-stats-sep">·</span>
          <span data-testid="session-speed">
            {speedStatus !== null && (
              <>
                <SpeedResult status={speedStatus} />
                {(tokensPerSecond !== null || avgTokensPerSecond !== null) && ' '}
              </>
            )}
            {tokensPerSecond !== null && `${formatInstantSpeed(tokensPerSecond)} t/s`}
            {tokensPerSecond !== null && avgTokensPerSecond !== null && ' '}
            {avgTokensPerSecond !== null && `avg ${formatAvgSpeed(avgTokensPerSecond)} t/s`}
          </span>
        </>
      )}
    </>
  );
}

function lastLiveUsage(events: SessionEvent[]): LiveUsage | null {
  let live: LiveUsage | null = null;
  for (const event of events) {
    if (event.type === 'usage') {
      live = { usage: event.usage, speed: event.speed };
    }
  }
  return live;
}

function lastStatsEvent(events: SessionEvent[]): SessionStats | null {
  let latest: SessionStats | null = null;
  for (const event of events) {
    if (event.type === 'stats') latest = event.stats;
  }
  return latest;
}

export function resolveFooter(
  events: SessionEvent[],
  stats?: SessionStats | null,
): FooterData | null {
  const live = lastLiveUsage(events);
  const liveStats = lastStatsEvent(events);
  if (liveStats) {
    return {
      model: liveStats.model ?? null,
      percent: liveStats.contextUsage?.percent ?? null,
      input: liveStats.tokens.input,
      output: liveStats.tokens.output,
      cached: liveStats.tokens.cacheRead + liveStats.tokens.cacheWrite,
      tokensPerSecond: null,
      avgTokensPerSecond: finiteOrNull(liveStats.avgTokensPerSecond),
      toolCalls: liveStats.toolCalls,
    };
  }
  if (live) {
    return {
      model: stats?.model ?? null,
      percent: stats?.contextUsage?.percent ?? null,
      input: live.usage.input,
      output: live.usage.output,
      cached: live.usage.cacheRead + live.usage.cacheWrite,
      tokensPerSecond: finiteOrNull(live.speed?.tokensPerSecond),
      avgTokensPerSecond: finiteOrNull(live.speed?.avgTokensPerSecond),
      toolCalls: stats?.toolCalls ?? 0,
    };
  }
  if (stats) {
    return {
      model: stats.model ?? null,
      percent: stats.contextUsage?.percent ?? null,
      input: stats.tokens.input,
      output: stats.tokens.output,
      cached: stats.tokens.cacheRead + stats.tokens.cacheWrite,
      tokensPerSecond: null,
      avgTokensPerSecond: finiteOrNull(stats.avgTokensPerSecond),
      toolCalls: stats.toolCalls,
    };
  }
  return null;
}

function finiteOrNull(value: number | undefined | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export {
  formatAvgSpeed,
  formatCost,
  formatInstantSpeed,
  formatTokens,
} from '../lib/format';