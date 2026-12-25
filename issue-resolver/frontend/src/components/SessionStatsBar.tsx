import { useMemo } from 'react';
import type {
  PiLiveEvent,
  PiSessionFileEntry,
  SessionStats,
} from '@issue-resolver/shared';
import { formatAvgSpeed, formatInstantSpeed, formatTokens } from '../lib/format';
import { formatDuration, useNow } from '../lib/time';
import CacheIcon from './icons/CacheIcon';
import TokenDownIcon from './icons/TokenDownIcon';
import TokenUpIcon from './icons/TokenUpIcon';
import AnsiText, { parseAnsi } from './session-view/AnsiText';
import { interpretSession, sessionUsageOf } from './session-view/pi';
import {
  phaseLabel,
  workingElapsedMs,
  workingPhase,
} from './session-view/phase';

const SPEED_STATUS_KEY = 'tokenSpeed';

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
  entries?: readonly PiSessionFileEntry[];
  events?: readonly PiLiveEvent[];
  stats?: SessionStats | null;
  statuses?: StatusEntry[];
  className?: string;
  running?: boolean;
  startedAt?: string | null;
  showWorking?: boolean;
}

export default function SessionStatsBar({
  entries,
  events,
  stats,
  statuses,
  className,
  running = false,
  startedAt = null,
  showWorking = false,
}: SessionStatsBarProps) {
  const footer = useMemo(
    () => resolveFooter(events, entries, stats),
    [events, entries, stats],
  );
  const analyzed = useMemo(
    () => (showWorking ? interpretSession({ entries, events }) : null),
    [showWorking, entries, events],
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

export function resolveFooter(
  events?: readonly PiLiveEvent[],
  entries?: readonly PiSessionFileEntry[],
  stats?: SessionStats | null,
): FooterData | null {
  const { usage, model } = sessionUsageOf({ entries, events });
  const hasTokens =
    usage !== null &&
    (usage.input !== 0 ||
      usage.output !== 0 ||
      usage.cacheRead !== 0 ||
      usage.cacheWrite !== 0 ||
      usage.totalTokens !== 0);
  if (usage && hasTokens) {
    return {
      model: model ?? stats?.model ?? null,
      percent: stats?.contextUsage?.percent ?? null,
      input: usage.input,
      output: usage.output,
      cached: usage.cacheRead + usage.cacheWrite,
      tokensPerSecond: null,
      avgTokensPerSecond: finiteOrNull(stats?.avgTokensPerSecond),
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
