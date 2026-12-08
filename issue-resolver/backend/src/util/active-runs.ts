import { isSessionStale } from '@issue-resolver/shared';
import { nowIso } from '../db/rows';

export interface ActiveRuns {
  has(id: string): boolean;
  add(id: string): void;
  delete(id: string): void;
  first(): string | null;
}

export interface ActiveRunWatch {
  has(id: string): boolean;
  add(id: string): void;
  touch(id: string): void;
  delete(id: string): void;
  seenAt(id: string): string | null;
}

export function skipIfActive(
  isActive: (id: string) => boolean,
  kind: string,
  issueId: string,
  trigger?: string,
): boolean {
  if (!isActive(issueId)) return false;
  console.error('agent skipped: run already active', {
    kind,
    issueId,
    trigger: trigger ?? 'manual',
  });
  return true;
}

export function createActiveRuns(): ActiveRuns {
  const active = new Set<string>();
  return {
    has: (id) => active.has(id),
    add: (id) => void active.add(id),
    delete: (id) => void active.delete(id),
    first: () => active.values().next().value ?? null,
  };
}

export function createActiveRunWatch(staleMs: number): ActiveRunWatch {
  const seenAt = new Map<string, string>();
  return {
    has: (id) => {
      const last = seenAt.get(id);
      if (last === undefined) return false;
      if (!isSessionStale(last, Date.now(), staleMs)) return true;
      seenAt.delete(id);
      return false;
    },
    add: (id) => void seenAt.set(id, nowIso()),
    touch: (id) => {
      if (seenAt.has(id)) seenAt.set(id, nowIso());
    },
    delete: (id) => void seenAt.delete(id),
    seenAt: (id) => seenAt.get(id) ?? null,
  };
}