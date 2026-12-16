import { fmtTokens } from '../detectors/types';
import { PriceBook } from '../pricing';
import { appendEvent, loadConfig, loadState, saveState, tokleakHome, type SessionState } from './store';
import { readSessionTail } from './tail';
import { postToolUse, postToolUseFailure, preToolUse, resetReads } from './tools';

export const HOOK_EVENTS = ['session-start', 'user-prompt-submit', 'pre-tool-use', 'post-tool-use', 'post-tool-use-failure'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

type Obj = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export interface HookContext {
  home?: string;
  now?: number;
  prices?: PriceBook;
}

/** Output written to stdout for Claude Code; undefined means "no decision" (allow). */
export type HookResult = Obj | undefined;

export async function runHook(event: HookEvent, input: Obj, ctx: HookContext = {}): Promise<HookResult> {
  const home = ctx.home ?? tokleakHome();
  const sessionId = str(input.session_id);
  if (!sessionId) return undefined;
  const now = ctx.now ?? Date.now();
  switch (event) {
    case 'session-start':
      return sessionStart(sessionId, input, home, now);
    case 'user-prompt-submit':
      return userPromptSubmit(sessionId, input, home, now, ctx.prices ?? new PriceBook());
    case 'pre-tool-use':
      return preToolUse(sessionId, input, { home, now });
    case 'post-tool-use':
      return postToolUse(sessionId, input, { home, now });
    case 'post-tool-use-failure':
      return postToolUseFailure(sessionId, input, { home, now });
  }
}

/**
 * On resume, remembers what Claude Code reports (exact cache-write cost, v2.1.251+). After
 * compaction, forgets the reads the re-read guard saw: they are no longer in context.
 */
async function sessionStart(sessionId: string, input: Obj, home: string, now: number): Promise<HookResult> {
  if (input.source === 'compact') {
    await resetReads(sessionId, home);
    return undefined;
  }
  if (input.source !== 'resume') return undefined;
  const state = await loadState(sessionId, home);
  const resume: SessionState['resume'] = { at: now };
  const secs = optNum(input.seconds_since_last_response);
  const tokens = optNum(input.context_tokens);
  const usd = optNum(input.estimated_cache_write_usd);
  if (secs !== undefined) resume.secondsSinceLastResponse = secs;
  if (tokens !== undefined) resume.contextTokens = tokens;
  if (usd !== undefined) resume.estimatedCacheWriteUsd = usd;
  if (typeof input.prompt_cache_likely_expired === 'boolean') resume.cacheLikelyExpired = input.prompt_cache_likely_expired;
  await saveState(sessionId, { ...state, resume }, home);
  return undefined;
}

const fmtAgo = (sec: number) =>
  sec >= 2 * 86400 ? `${Math.round(sec / 86400)} days` : sec >= 7200 ? `${Math.round(sec / 3600)} h` : `${Math.max(1, Math.round(sec / 60))} min`;
const fmtUsd = (usd: number) => `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(0)}`;

/**
 * G1 resume guard: the first prompt after the prompt cache expired re-writes the whole context.
 * Block it once with the cost, so the user can /compact or start fresh; sending again passes.
 */
async function userPromptSubmit(sessionId: string, input: Obj, home: string, now: number, prices: PriceBook): Promise<HookResult> {
  const prompt = str(input.prompt) ?? '';
  if (prompt.trimStart().startsWith('/')) return undefined; // slash commands, including /compact and /clear
  const transcript = str(input.transcript_path);
  if (!transcript) return undefined;

  const config = (await loadConfig(home)).guards.resume;
  if (!config.enabled) return undefined;
  const tail = await readSessionTail(transcript);
  if (!tail) return undefined;

  const lastMs = Date.parse(tail.lastResponseAt);
  if (!Number.isFinite(lastMs)) return undefined;
  const state = await loadState(sessionId, home);
  if (state.warnedFor === tail.lastResponseAt) return undefined; // already warned: this is the re-send

  const idleSeconds = Math.max(0, (now - lastMs) / 1000);
  const ttlSeconds = tail.ttl === '1h' ? 3600 : 300;
  let tokens = tail.contextTokens;
  let usd: number | undefined;
  const rate = prices.writeRate(tail.model, tail.ttl);
  if (rate !== undefined) usd = tokens * rate;
  let expired = idleSeconds > ttlSeconds;

  // Prefer Claude Code's own numbers when this session was resumed after its last response.
  const r = state.resume;
  if (r && r.at >= lastMs) {
    if (r.cacheLikelyExpired === true) expired = true;
    if (r.contextTokens !== undefined) tokens = r.contextTokens;
    if (r.estimatedCacheWriteUsd !== undefined) usd = r.estimatedCacheWriteUsd;
  }

  if (!expired) return undefined;
  if (usd !== undefined ? usd < config.minUsd : tokens < config.minTokens) return undefined;

  await saveState(sessionId, { ...state, warnedFor: tail.lastResponseAt }, home);
  await appendEvent(
    { ts: new Date(now).toISOString(), guard: 'resume', action: 'block', sessionId, tokens, ...(usd !== undefined ? { usd } : {}), idleSeconds: Math.round(idleSeconds) },
    home,
  );
  const cost = usd !== undefined ? ` (~${fmtUsd(usd)})` : '';
  const reason = [
    `tokleak: this session was idle for ${fmtAgo(idleSeconds)}, so its ${tail.ttl} prompt cache expired.`,
    `Sending this prompt writes all ${fmtTokens(tokens)} tokens of context to the cache again${cost}.`,
    'Cheaper: run /compact first, or /clear and continue from a short summary.',
    'To send it anyway, submit the same prompt again. This warning shows once.',
  ].join('\n');
  return { decision: 'block', reason };
}

/** Reads all of stdin as JSON; resolves undefined on empty or invalid input. */
export async function readStdinJson(stream: NodeJS.ReadableStream = process.stdin): Promise<Obj | undefined> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs a hook so that it can never get in the way: any error, bad input or a run longer than
 * `budgetMs` yields no decision, and the caller exits 0.
 */
export async function runHookSafely(
  event: string,
  read: () => Promise<Obj | undefined>,
  ctx: HookContext = {},
  budgetMs = 2000,
  onError: (e: unknown) => void = () => {},
): Promise<HookResult> {
  if (!(HOOK_EVENTS as readonly string[]).includes(event)) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    timer.unref?.();
  });
  const work = (async () => {
    const input = await read();
    return input ? runHook(event as HookEvent, input, ctx) : undefined;
  })().catch((e: unknown) => {
    onError(e);
    return undefined;
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
