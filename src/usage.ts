import { basename } from 'node:path';
import type { PlanConfig } from './guard/store';
import type { SessionTail } from './guard/tail';
import { addUsage, emptyUsage, type Session, type Usage } from './model';
import { PriceBook } from './pricing';

const HOUR = 3_600_000;
const WINDOW_MS = 5 * HOUR;
const WEEK_MS = 7 * 24 * HOUR;

export interface UsagePoint {
  /** The API message id; the same request can be carried in a resumed or forked transcript. */
  id?: string;
  at: number;
  model: string;
  usage: Usage;
}

interface Totals {
  tokens: Usage;
  costUsd: number;
  requests: number;
}

export interface UsageReport {
  schema: 1;
  now: string;
  window: ({ start: string; end: string } & Totals) | null;
  week: { start: string } & Totals;
  latest: {
    sessionId: string;
    project?: string;
    lastResponseAt: string;
    ttl: '5m' | '1h';
    expiresAt: string;
    cacheSecondsLeft: number;
    contextTokens: number;
  } | null;
  plan: { id: PlanConfig['id']; budgetUsd: number; windowPercent: number | null };
}

const floorHour = (ms: number) => Math.floor(ms / HOUR) * HOUR;

/**
 * The 5-hour window containing `now`, ccusage-style: a window starts at its first message floored
 * to the hour; the next starts at the first message at or after the previous end. Null when idle.
 */
export function currentWindow(points: UsagePoint[], now: number): { start: number; end: number } | null {
  const times = points.map((p) => p.at).filter((t) => t <= now).sort((a, b) => a - b);
  let win: { start: number; end: number } | null = null;
  for (const t of times) {
    if (!win || t >= win.end) {
      const start = floorHour(t);
      win = { start, end: start + WINDOW_MS };
    }
  }
  return win && now < win.end ? win : null;
}

function totals(points: UsagePoint[], prices: PriceBook): Totals {
  let tokens = emptyUsage();
  let costUsd = 0;
  for (const p of points) {
    tokens = addUsage(tokens, p.usage);
    costUsd += prices.cost(p.model, p.usage) ?? 0;
  }
  return { tokens, costUsd, requests: points.length };
}

export function usagePoints(sessions: Session[]): UsagePoint[] {
  const out: UsagePoint[] = [];
  for (const s of sessions) {
    for (const r of s.requests) {
      if (r.duplicate || !r.timestamp) continue;
      const at = Date.parse(r.timestamp);
      if (Number.isFinite(at)) out.push({ id: r.id, at, model: r.model, usage: r.usage });
    }
  }
  return out;
}

/** All points, each request once: the earliest-started transcript keeps it, like markDuplicates. */
export function dedupeSummaries(summaries: { startedAt?: string; points: UsagePoint[] }[]): UsagePoint[] {
  const order = [...summaries].sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  const seen = new Set<string>();
  const out: UsagePoint[] = [];
  for (const s of order) {
    for (const p of s.points) {
      if (p.id) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
      }
      out.push(p);
    }
  }
  return out;
}

export function buildUsage(
  sessions: Session[],
  latest: { session: Session; tail: SessionTail } | null,
  plan: PlanConfig,
  now: number,
  prices = new PriceBook(),
): UsageReport {
  const l = latest
    ? { sessionId: latest.session.id, ...(latest.session.project ? { project: latest.session.project } : {}), tail: latest.tail }
    : null;
  return buildUsageFromPoints(usagePoints(sessions), l, plan, now, prices);
}

export function buildUsageFromPoints(
  points: UsagePoint[],
  latest: { sessionId: string; project?: string; tail: SessionTail } | null,
  plan: PlanConfig,
  now: number,
  prices = new PriceBook(),
): UsageReport {
  const win = currentWindow(points, now);
  const window = win
    ? {
        start: new Date(win.start).toISOString(),
        end: new Date(win.end).toISOString(),
        ...totals(points.filter((p) => p.at >= win.start && p.at <= now), prices),
      }
    : null;
  const weekStart = now - WEEK_MS;
  const week = { start: new Date(weekStart).toISOString(), ...totals(points.filter((p) => p.at >= weekStart && p.at <= now), prices) };

  let latestOut: UsageReport['latest'] = null;
  const last = latest ? Date.parse(latest.tail.lastResponseAt) : NaN;
  if (latest && Number.isFinite(last)) {
    const ttlMs = latest.tail.ttl === '1h' ? HOUR : 5 * 60_000;
    latestOut = {
      sessionId: latest.sessionId,
      ...(latest.project ? { project: basename(latest.project) } : {}),
      lastResponseAt: latest.tail.lastResponseAt,
      ttl: latest.tail.ttl,
      expiresAt: new Date(last + ttlMs).toISOString(),
      // The session may have answered after `now` was taken; never report more than the lifetime.
      cacheSecondsLeft: Math.min(ttlMs / 1000, Math.max(0, Math.round((last + ttlMs - now) / 1000))),
      contextTokens: latest.tail.contextTokens,
    };
  }

  const windowPercent = plan.budgetUsd > 0 && window ? Math.round((window.costUsd / plan.budgetUsd) * 100) : plan.budgetUsd > 0 ? 0 : null;
  return {
    schema: 1,
    now: new Date(now).toISOString(),
    window,
    week,
    latest: latestOut,
    plan: { id: plan.id, budgetUsd: plan.budgetUsd, windowPercent },
  };
}
