import { fmtTokens, type Detector, type Finding } from './types';

const shortModel = (m: string) => m.replace(/^claude-/, '').replace(/-\d{8}$/, '');
const fmtGap = (min: number) => (min >= 120 ? `${Math.round(min / 60)}h` : `${Math.round(min)}m`);

/**
 * Finds requests that rebuilt the prompt cache in the middle of a session: most of the context
 * the previous request had cached was written again instead of read. Causes:
 * - `model`: the model changed (caches are per model);
 * - `idle`: the gap since the previous request exceeded the cache lifetime;
 * - `prefix`: something early in the prompt changed (CLAUDE.md, tools, MCP servers).
 * Requests right after a compaction are expected to rebuild and are skipped.
 */
export const cacheMissDetector: Detector = ({ session, prices, options }) => {
  const out: Finding[] = [];
  const reqs = session.requests;
  const ttl: '5m' | '1h' = reqs.some((r) => (r.usage.cacheWrite1h ?? 0) > 0) ? '1h' : '5m';
  const ttlMin = ttl === '1h' ? 60 : 5;
  const compacted = new Set(session.compactions);

  for (let i = 1; i < reqs.length; i++) {
    const r = reqs[i]!;
    const p = reqs[i - 1]!;
    if (r.duplicate || compacted.has(i)) continue;
    const prevContext = p.usage.input + p.usage.cacheRead + p.usage.cacheWrite;
    const lost = prevContext - r.usage.cacheRead;
    const inputNow = r.usage.input + r.usage.cacheRead + r.usage.cacheWrite;
    // Providers without explicit cache writes (OpenAI) show a rebuild as uncached input instead.
    const notFromCache = r.usage.cacheWrite + r.usage.input;
    if (lost < options.cacheMissMinTokens || notFromCache < inputNow / 2) continue;
    const rewritten = Math.min(lost, notFromCache);

    const gapMin =
      r.timestamp && p.timestamp ? (Date.parse(r.timestamp) - Date.parse(p.timestamp)) / 60_000 : Number.NaN;
    const writeRate = prices.writeRate(r.model, ttl);
    const readRate = prices.readRate(r.model);

    let title: string;
    let fix: string;
    let pattern: string;
    let wastedTokens = rewritten;
    let usdPerToken = writeRate !== undefined && readRate !== undefined ? writeRate - readRate : undefined;

    if (r.model !== p.model) {
      pattern = 'Cache: model switch';
      title = `Model switch ${shortModel(p.model)} → ${shortModel(r.model)} rewrote ${fmtTokens(rewritten)} cached tokens`;
      fix = 'Caches are per model: pick the model at the start of a session, or /compact before switching models.';
    } else if (gapMin > ttlMin) {
      pattern = 'Cache: resumed after a break';
      wastedTokens = Math.max(0, rewritten - options.compactKeepTokens);
      // The alternative (a compacted or fresh session) would not have rewritten this context at all.
      usdPerToken = writeRate;
      title = `Cache expired during a ${fmtGap(gapMin)} break; ${fmtTokens(rewritten)} tokens written again`;
      // Compacting after the break would re-send the expired context too, so the advice is about before.
      fix = `The ${ttl} cache expired during the break, so the whole context was written again. Before stepping away from a long session, /compact it, or continue later in a new session from a short summary.`;
    } else {
      pattern = 'Cache: prompt prefix changed';
      title = `Prompt prefix changed; ${fmtTokens(rewritten)} cached tokens rewritten`;
      fix = 'Something early in the prompt changed (CLAUDE.md, MCP servers, tool list or settings). Avoid changing those mid-session.';
    }
    if (wastedTokens <= 0) continue;

    const f: Finding = { detector: 'cache-miss', sessionId: session.id, title, wastedTokens, toolCallIds: [], fix, requestId: r.id, pattern };
    if (usdPerToken !== undefined) f.wastedUsd = wastedTokens * usdPerToken;
    out.push(f);
  }
  return out;
};
