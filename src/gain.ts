import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { analyze, markDuplicates } from './analyze';
import { fmtTokens, type Finding } from './detectors/types';
import { readJson, tokleakHome, writeJson, type GuardEvent, type GuardName } from './guard/store';
import type { ModelRequest, Session } from './model';
import { PriceBook } from './pricing';

/** Remembers when the guards were first installed, so `gain` can compare before and after. */
export async function recordInstall(now = Date.now(), home = tokleakHome()): Promise<void> {
  const file = join(home, 'installed.json');
  const prev = await readJson(file).catch(() => undefined);
  if (prev && typeof prev.at === 'string') return;
  await writeJson(file, { at: new Date(now).toISOString() });
}

/**
 * When the guards were installed: the recorded date, else the oldest backup set (every install
 * makes one), else the first guard event. Undefined when none exists.
 */
export async function installedAt(events: GuardEvent[], home = tokleakHome()): Promise<number | undefined> {
  const rec = await readJson(join(home, 'installed.json')).catch(() => undefined);
  if (rec && typeof rec.at === 'string' && Number.isFinite(Date.parse(rec.at))) return Date.parse(rec.at);
  try {
    const sets = (await readdir(join(home, 'backups'))).sort();
    // Backup dirs are ISO timestamps with ':' and '.' replaced by '-'.
    const m = sets[0] && /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/.exec(sets[0]);
    if (m) return Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  } catch {
    // no backups
  }
  const first = events.map((e) => Date.parse(e.ts)).filter(Number.isFinite).sort((a, b) => a - b)[0];
  return first;
}

export interface GuardGain {
  guard: GuardName;
  count: number;
  /** Tokens involved (kept out of context, or context that would have been re-written). */
  tokens: number;
  /** Estimated USD saved; undefined when no event could be priced. */
  usd?: number;
  /** resume: prompts sent again right away, so nothing was saved. */
  sentAnyway?: number;
}

const ms = (r: ModelRequest) => (r.timestamp ? Date.parse(r.timestamp) : Number.NaN);
const ttlOf = (s: Session): '5m' | '1h' => (s.requests.some((r) => (r.usage.cacheWrite1h ?? 0) > 0) ? '1h' : '5m');

/** Requests in the session after `at` and before the next compaction (the context they shared). */
function laterRequests(s: Session, at: number): ModelRequest[] {
  const out: ModelRequest[] = [];
  const compacted = new Set(s.compactions);
  for (const r of s.requests) {
    if (!(ms(r) > at)) continue;
    if (out.length && compacted.has(r.index)) break;
    if (!r.duplicate) out.push(r);
  }
  return out;
}

/**
 * Estimates what each guard intervention saved, using the session transcript where it is found:
 * - resume: the re-write it warned about, minus what the next request actually cost; a prompt
 *   that was sent again and re-wrote the context counts as "sent anyway" and saves nothing;
 * - trim, reread: the tokens kept out, written to the cache once and then read by every later
 *   request until the session ended or compacted;
 * - retry: counted only, since the attempts it prevented cannot be seen.
 */
export function guardGains(events: GuardEvent[], sessions: Session[], prices = new PriceBook()): GuardGain[] {
  const byId = new Map<string, Session>();
  for (const s of sessions) if (!s.parentId) byId.set(s.id, s);
  const out = new Map<GuardName, GuardGain>();
  const add = (e: GuardEvent, usd: number | undefined, sentAnyway = false) => {
    const g = out.get(e.guard) ?? { guard: e.guard, count: 0, tokens: 0 };
    g.count++;
    g.tokens += e.tokens;
    if (usd !== undefined) g.usd = (g.usd ?? 0) + usd;
    if (sentAnyway) g.sentAnyway = (g.sentAnyway ?? 0) + 1;
    out.set(e.guard, g);
  };

  for (const e of events) {
    const at = Date.parse(e.ts);
    const s = byId.get(e.sessionId);
    const later = s && Number.isFinite(at) ? laterRequests(s, at) : [];
    const model = later[0]?.model ?? s?.requests.at(-1)?.model;
    if (e.guard === 'resume') {
      const next = later[0];
      const rate = model ? prices.writeRate(model, s ? ttlOf(s) : '1h') : undefined;
      const would = e.usd ?? (rate !== undefined ? e.tokens * rate : undefined);
      if (!next) {
        // Never sent in this session (cleared or left): the whole re-write was avoided.
        add(e, would);
        continue;
      }
      const rewrote = next.usage.cacheWrite + next.usage.input >= e.tokens / 2 && !s!.compactions.includes(next.index);
      if (rewrote) {
        add(e, 0, true);
        continue;
      }
      const cost = prices.cost(next.model, next.usage);
      add(e, would !== undefined && cost !== undefined ? Math.max(0, would - cost) : would);
      continue;
    }
    if (e.guard === 'trim' || e.guard === 'reread') {
      if (!model) {
        add(e, undefined);
        continue;
      }
      const write = prices.writeRate(model, s ? ttlOf(s) : '1h');
      const read = prices.readRate(model);
      if (write === undefined || read === undefined) {
        add(e, undefined);
        continue;
      }
      // The first later request would have written the output; every one after it read it.
      add(e, e.tokens * (write + read * Math.max(0, later.length - 1)));
      continue;
    }
    add(e, undefined);
  }
  const order: GuardName[] = ['resume', 'trim', 'reread', 'retry'];
  return order.flatMap((g) => (out.has(g) ? [out.get(g)!] : []));
}

/** Waste classes, each matched to the guard meant to reduce it. */
export const CLASSES = [
  { id: 'resume', label: 'Resume after a break', guard: 'resume' },
  { id: 'output', label: 'Large tool outputs', guard: 'trim' },
  { id: 'reread', label: 'Re-reads', guard: 'reread' },
  { id: 'retry', label: 'Retry loops', guard: 'retry' },
  { id: 'cache', label: 'Other cache misses', guard: undefined },
] as const;
export type ClassId = (typeof CLASSES)[number]['id'];

export function classOf(f: Finding): ClassId {
  if (f.detector === 'cache-miss') return f.pattern === 'Cache: resumed after a break' ? 'resume' : 'cache';
  if (f.detector === 'reread') return 'reread';
  if (f.detector === 'retry-loop') return 'retry';
  return 'output';
}

export interface WindowStats {
  sessions: number;
  totalTokens: number;
  costUsd: number;
  /** Avoidable USD per class. */
  wasted: Record<ClassId, number>;
}

export interface Comparison {
  installedAt: number;
  /** Length of each window in ms. */
  windowMs: number;
  before: WindowStats;
  after: WindowStats;
}

const emptyWasted = (): Record<ClassId, number> => ({ resume: 0, output: 0, reread: 0, retry: 0, cache: 0 });

function stats(sessions: Session[], prices: PriceBook): WindowStats {
  const report = analyze(sessions, { prices });
  const wasted = emptyWasted();
  for (const f of report.findings) wasted[classOf(f)] += f.wastedUsd ?? 0;
  return { sessions: report.totals.sessions, totalTokens: report.totals.totalTokens, costUsd: report.totals.costUsd ?? 0, wasted };
}

/**
 * Splits sessions at the install date (by when they started) into two windows of equal length
 * and measures avoidable cost in each. Resumed sessions are de-duplicated across both windows.
 */
export function compareWindows(sessions: Session[], installed: number, windowMs: number, prices = new PriceBook()): Comparison {
  markDuplicates(sessions);
  const start = (s: Session) => (s.startedAt ? Date.parse(s.startedAt) : Number.NaN);
  const before = sessions.filter((s) => start(s) >= installed - windowMs && start(s) < installed);
  const after = sessions.filter((s) => start(s) >= installed && start(s) < installed + windowMs);
  return { installedAt: installed, windowMs, before: stats(before, prices), after: stats(after, prices) };
}

/** Fewer sessions than this after the install and the comparison is called too early. */
export const MIN_SESSIONS_AFTER = 20;

export interface GainReport {
  installedAt?: number;
  guards: GuardGain[];
  comparison?: Comparison;
}

const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
const days = (ms: number) => {
  const d = ms / 86_400_000;
  return d >= 1.5 ? `${Math.round(d)} days` : `${Math.max(1, Math.round(ms / 3_600_000))} h`;
};

/** Per-session avoidable cost, and its change from before to after. */
const perSession = (w: WindowStats, v: number) => (w.sessions ? v / w.sessions : 0);
const change = (b: number, a: number) => (b > 0 ? `${a >= b ? '+' : '−'}${Math.round((Math.abs(a - b) / b) * 100)}%` : '');

export function renderGain(r: GainReport, now = Date.now()): string {
  const lines: string[] = [];
  if (r.installedAt === undefined) {
    lines.push('tokleak gain · guards not installed', '', 'Install them with `npx tokleak guard install`, then come back in a week.');
    return `${lines.join('\n')}\n`;
  }
  lines.push(`tokleak gain · guards installed ${new Date(r.installedAt).toISOString().slice(0, 10)} (${days(now - r.installedAt)} ago)`, '');

  lines.push('Guard interventions');
  if (!r.guards.length) lines.push('  none yet');
  const what: Record<GuardName, (g: GuardGain) => string> = {
    resume: (g) => `${g.count} prompt${g.count > 1 ? 's' : ''} held${g.sentAnyway ? ` (${g.sentAnyway} sent anyway)` : ''}`,
    trim: (g) => `${g.count} output${g.count > 1 ? 's' : ''} trimmed, ${fmtTokens(g.tokens)} tokens kept out`,
    reread: (g) => `${g.count} re-read${g.count > 1 ? 's' : ''} stopped, ${fmtTokens(g.tokens)} tokens`,
    retry: (g) => `${g.count} repeated failure${g.count > 1 ? 's' : ''} flagged`,
  };
  for (const g of r.guards) {
    const saved = g.usd !== undefined ? `~${usd(g.usd)}` : g.guard === 'retry' ? '' : 'unpriced';
    lines.push(`  ${g.guard.padEnd(7)} ${saved.padStart(8)}  ${what[g.guard](g)}`);
  }
  const total = r.guards.reduce((a, g) => a + (g.usd ?? 0), 0);
  if (r.guards.length) lines.push(`  ${'total'.padEnd(7)} ${`~${usd(total)}`.padStart(8)}  estimated saving`);

  const c = r.comparison;
  if (c && c.after.sessions === 0) {
    lines.push('', 'Before vs after install: no sessions started since the install yet.');
  } else if (c) {
    lines.push('', `Before vs after install (${days(c.windowMs)} each, avoidable cost per session)`);
    lines.push(`  ${''.padEnd(22)} ${'before'.padStart(9)} ${'after'.padStart(9)} ${'change'.padStart(7)}`);
    for (const k of CLASSES) {
      const b = perSession(c.before, c.before.wasted[k.id]);
      const a = perSession(c.after, c.after.wasted[k.id]);
      if (b === 0 && a === 0) continue;
      lines.push(`  ${k.label.padEnd(22)} ${usd(b).padStart(9)} ${usd(a).padStart(9)} ${change(b, a).padStart(7)}`);
    }
    const sum = (w: WindowStats) => Object.values(w.wasted).reduce((x, y) => x + y, 0);
    const b = perSession(c.before, sum(c.before));
    const a = perSession(c.after, sum(c.after));
    lines.push(`  ${'Avoidable, total'.padEnd(22)} ${usd(b).padStart(9)} ${usd(a).padStart(9)} ${change(b, a).padStart(7)}`);
    lines.push(`  ${'Sessions'.padEnd(22)} ${String(c.before.sessions).padStart(9)} ${String(c.after.sessions).padStart(9)}`);
    if (c.after.sessions < MIN_SESSIONS_AFTER) {
      lines.push('', `Too early to call: ${c.after.sessions} session${c.after.sessions === 1 ? '' : 's'} since install (want ${MIN_SESSIONS_AFTER}+).`);
    }
  }
  lines.push('', 'Savings are estimates from list prices; the comparison also moves with how you worked each week.');
  return `${lines.join('\n')}\n`;
}
