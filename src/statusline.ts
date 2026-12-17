import { fmtTokens } from './detectors/types';
import { readSessionTail } from './guard/tail';
import { PriceBook } from './pricing';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

const C = { dim: '\x1b[2m', yellow: '\x1b[33m', red: '\x1b[31m', reset: '\x1b[0m' };

export interface StatuslineOptions {
  color?: boolean;
  now?: number;
  prices?: PriceBook;
}

/**
 * One status line from Claude Code's statusline JSON:
 * `ctx 214k · cache 38m · $3.10 · last miss: model switch`.
 * Falls back to the transcript when the `prompt_cache` fields are missing (older versions).
 */
export async function renderStatusline(input: Obj, opts: StatuslineOptions = {}): Promise<string> {
  const now = opts.now ?? Date.now();
  const prices = opts.prices ?? new PriceBook();
  const paint = (c: keyof typeof C, s: string) => (opts.color ? `${C[c]}${s}${C.reset}` : s);
  const model = str(obj(input.model)?.id) ?? 'unknown';

  const usage = obj(obj(input.context_window)?.current_usage);
  let ctx: number | undefined = usage
    ? (optNum(usage.input_tokens) ?? 0) + (optNum(usage.cache_creation_input_tokens) ?? 0) + (optNum(usage.cache_read_input_tokens) ?? 0)
    : undefined;

  const pc = obj(input.prompt_cache);
  let ttl: '5m' | '1h' = pc?.ttl === '5m' ? '5m' : '1h';
  let warm = typeof pc?.warm === 'boolean' ? pc.warm : undefined;
  let leftSec: number | undefined;
  const expiresAt = optNum(pc?.expires_at);
  if (expiresAt !== undefined) leftSec = expiresAt - now / 1000;

  if (warm === undefined || ctx === undefined) {
    const path = str(input.transcript_path);
    const tail = path ? await readSessionTail(path).catch(() => undefined) : undefined;
    if (tail) {
      ctx ??= tail.contextTokens;
      if (warm === undefined) {
        ttl = tail.ttl;
        leftSec = (ttl === '1h' ? 3600 : 300) - (now - Date.parse(tail.lastResponseAt)) / 1000;
        warm = leftSec > 0;
      }
    }
  }

  const parts: string[] = [];
  if (ctx) parts.push(`ctx ${fmtTokens(ctx)}`);
  if (warm === true && leftSec !== undefined && leftSec > 0) {
    const min = Math.ceil(leftSec / 60);
    parts.push(min <= 10 ? paint('yellow', `cache ${min}m`) : `cache ${min}m`);
  } else if (warm === false && ctx) {
    const recache = optNum(pc?.recache_tokens_if_cold) ?? ctx;
    const rate = prices.writeRate(model, ttl);
    const cost = rate !== undefined ? ` ≈ $${(recache * rate).toFixed(2)}` : '';
    parts.push(paint('red', `cache cold: next prompt rewrites ${fmtTokens(recache)}${cost}`));
  }
  const cost = optNum(obj(input.cost)?.total_cost_usd);
  if (cost !== undefined) parts.push(`$${cost.toFixed(2)}`);
  const cause = str(pc?.last_miss_cause);
  if (cause) parts.push(paint('dim', `last miss: ${cause.replace(/_/g, ' ')}`));
  return parts.join(' · ');
}
