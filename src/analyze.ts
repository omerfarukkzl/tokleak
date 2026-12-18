import { cacheMissDetector } from './detectors/cacheMiss';
import { carryDetector } from './detectors/carry';
import { hugeOutputDetector } from './detectors/hugeOutput';
import { rereadDetector } from './detectors/reread';
import { retryLoopDetector } from './detectors/retryLoop';
import {
  DEFAULT_DETECTOR_OPTIONS,
  dominantModel,
  type Detector,
  type DetectorOptions,
  type Finding,
} from './detectors/types';
import { addUsage, emptyUsage, totalTokens, type Session, type Usage } from './model';
import { groupFindings, patternOf, type Pattern } from './patterns';
import { PriceBook } from './pricing';

export const DETECTORS: Record<string, Detector> = {
  carry: carryDetector,
  reread: rereadDetector,
  'huge-output': hugeOutputDetector,
  'cache-miss': cacheMissDetector,
  'retry-loop': retryLoopDetector,
};

export interface SessionSummary {
  id: string;
  agent: Session['agent'];
  project?: string;
  title?: string;
  parentId?: string;
  startedAt?: string;
  model: string;
  requests: number;
  toolCalls: number;
  usage: Usage;
  totalTokens: number;
  costUsd?: number;
  wastedTokens: number;
  wastedUsd?: number;
}

export interface Report {
  sessions: SessionSummary[];
  findings: Finding[];
  /** Findings grouped by kind of call, most expensive first. */
  patterns: Pattern[];
  totals: {
    sessions: number;
    totalTokens: number;
    costUsd?: number;
    wastedTokens: number;
    wastedUsd?: number;
    /** Share of cost (or tokens, when no session has known prices) that was avoidable, 0–1. */
    wasteRatio: number;
    /** Sessions whose model has no known price; their waste is reported in tokens only. */
    unpricedSessions: number;
  };
}

export interface AnalyzeOptions {
  prices?: PriceBook;
  detectors?: string[];
  detectorOptions?: Partial<DetectorOptions>;
  redact?: boolean;
}

export function analyze(sessions: Session[], opts: AnalyzeOptions = {}): Report {
  const prices = opts.prices ?? new PriceBook();
  const options = { ...DEFAULT_DETECTOR_OPTIONS, ...opts.detectorOptions };
  const active = (opts.detectors ?? Object.keys(DETECTORS)).map((id) => {
    const d = DETECTORS[id];
    if (!d) throw new Error(`Unknown detector: ${id}`);
    return d;
  });

  markDuplicates(sessions);
  const summaries: SessionSummary[] = [];
  const merged = new Map<string, Finding>();

  for (const session of sessions) {
    if (session.requests.length === 0) continue;
    let usage = emptyUsage();
    let cost: number | undefined = 0;
    for (const r of session.requests) {
      if (r.duplicate) continue;
      usage = addUsage(usage, r.usage);
      const c = prices.cost(r.model, r.usage);
      cost = c === undefined || cost === undefined ? undefined : cost + c;
    }
    const own = withoutDoubleCounting(
      active.flatMap((d) => d({ session, prices, options, redact: Boolean(opts.redact) })),
    );
    const calls = new Map(session.toolCalls.map((c) => [c.id, c]));
    for (const f of own) {
      const call = calls.get(f.toolCallIds.at(-1) ?? '');
      if (call) f.pattern = patternOf(call);
    }
    for (const f of own) mergeFinding(merged, f);
    const wastedTokens = own.reduce((a, f) => a + f.wastedTokens, 0);
    const wastedUsd = own.every((f) => f.wastedUsd !== undefined)
      ? own.reduce((a, f) => a + (f.wastedUsd ?? 0), 0)
      : undefined;

    const s: SessionSummary = {
      id: session.id,
      agent: session.agent,
      model: dominantModel(session),
      requests: session.requests.length,
      toolCalls: session.toolCalls.length,
      usage,
      totalTokens: totalTokens(usage),
      wastedTokens,
    };
    if (session.project && !opts.redact) s.project = session.project; // even the folder name can name a client
    if (session.title) s.title = opts.redact ? session.id.slice(0, 8) : session.title;
    if (session.parentId) s.parentId = session.parentId;
    if (session.startedAt) s.startedAt = session.startedAt;
    if (cost !== undefined) s.costUsd = cost;
    if (wastedUsd !== undefined) s.wastedUsd = wastedUsd;
    summaries.push(s);
  }

  const findings = [...merged.values()];
  findings.sort((a, b) => (b.wastedUsd ?? 0) - (a.wastedUsd ?? 0) || b.wastedTokens - a.wastedTokens);

  const totalTok = summaries.reduce((a, s) => a + s.totalTokens, 0);
  const wastedTok = summaries.reduce((a, s) => a + s.wastedTokens, 0);
  const priced = summaries.filter((s) => s.costUsd !== undefined);
  const totals: Report['totals'] = {
    sessions: summaries.length,
    totalTokens: totalTok,
    wastedTokens: wastedTok,
    wasteRatio: 0,
    unpricedSessions: summaries.length - priced.length,
  };
  if (priced.length) {
    // USD totals cover priced sessions only; unpriced ones are counted in unpricedSessions.
    totals.costUsd = priced.reduce((a, s) => a + (s.costUsd ?? 0), 0);
    totals.wastedUsd = priced.reduce((a, s) => a + (s.wastedUsd ?? 0), 0);
    totals.wasteRatio = totals.costUsd > 0 ? Math.min(1, totals.wastedUsd / totals.costUsd) : 0;
  } else {
    totals.wasteRatio = totalTok > 0 ? Math.min(1, wastedTok / totalTok) : 0;
  }
  return { sessions: summaries, findings, patterns: groupFindings(findings), totals };
}

/**
 * Resumed and forked sessions copy earlier turns into a new transcript. Mark every request
 * whose id was already seen in an older transcript so it is billed and analyzed once.
 */
export function markDuplicates(sessions: Session[]): void {
  const order = [...sessions].sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  const seen = new Set<string>();
  for (const s of order) {
    for (const r of s.requests) {
      if (seen.has(r.id)) r.duplicate = true;
      else seen.add(r.id);
    }
  }
}

/** The same tool call can be carried in several transcripts; report it once with summed waste. */
function mergeFinding(into: Map<string, Finding>, f: Finding): void {
  const key = `${f.detector}:${f.toolCallIds.join(',') || f.requestId || f.title}`;
  const prev = into.get(key);
  if (!prev) {
    into.set(key, { ...f });
    return;
  }
  prev.wastedTokens += f.wastedTokens;
  if (prev.wastedUsd === undefined || f.wastedUsd === undefined) delete prev.wastedUsd;
  else prev.wastedUsd += f.wastedUsd;
  if (prev.detector === 'carry' && prev.turns !== undefined && f.turns !== undefined) {
    prev.turns += f.turns;
    prev.title = prev.title.replace(/re-sent \d+×$/, `re-sent ${prev.turns}×`);
  }
}

/**
 * A redundant read's `reread` finding already includes the cost of carrying it; drop the
 * `carry` finding for that same call so the waste is not counted twice.
 */
function withoutDoubleCounting(findings: Finding[]): Finding[] {
  const reread = new Set(findings.filter((f) => f.detector === 'reread').map((f) => f.toolCallIds.at(-1)));
  return findings.filter((f) => !(f.detector === 'carry' && reread.has(f.toolCallIds[0])));
}
