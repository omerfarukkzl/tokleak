import type { Usage } from './model';

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes. */
  cacheWrite: number;
  /** 1-hour cache writes; defaults to 2× input. */
  cacheWrite1h?: number;
}

const p = (input: number, output: number, cacheRead = input * 0.1, cacheWrite = input * 1.25): Price => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

/**
 * Anthropic first-party list prices (Nov 2026). Matched by longest prefix, so dated ids
 * such as `claude-sonnet-4-5-20250929` resolve too. Override with `--pricing file.json`.
 */
export const DEFAULT_PRICES: Record<string, Price> = {
  'claude-fable-5-2': p(8, 40, 0.2),
  'claude-mythos-5-2': p(8, 40, 0.2),
  'claude-fable-5-1': p(10, 50),
  'claude-mythos-5-1': p(10, 50),
  'claude-fable-5': p(10, 50),
  'claude-opus-5-5': p(4, 20, 0.2),
  'claude-opus-5': p(5, 25),
  'claude-opus-4-8': p(5, 25),
  'claude-opus-4-7': p(5, 25),
  'claude-opus-4-6': p(5, 25),
  'claude-opus-4-5': p(5, 25),
  'claude-opus-4-1': p(15, 75),
  'claude-opus-4': p(15, 75),
  'claude-sonnet-5-5': p(2, 10, 0.1),
  'claude-sonnet-5': p(2, 10),
  'claude-sonnet-4': p(3, 15),
  'claude-haiku-5-5': p(0.1, 0.5),
  'claude-haiku-4-5': p(1, 5),
  'claude-3-5-haiku': p(0.8, 4),
};

export const cacheWrite1hPrice = (pr: Price): number => pr.cacheWrite1h ?? pr.input * 2;

export class PriceBook {
  private readonly keys: string[];

  constructor(private readonly prices: Record<string, Price> = DEFAULT_PRICES) {
    this.keys = Object.keys(prices).sort((a, b) => b.length - a.length);
  }

  lookup(model: string): Price | undefined {
    const m = model.toLowerCase();
    const key = this.keys.find((k) => m.startsWith(k));
    return key ? this.prices[key] : undefined;
  }

  /** Cost in USD, or undefined when the model is unknown. */
  cost(model: string, u: Usage): number | undefined {
    const pr = this.lookup(model);
    if (!pr) return undefined;
    const w1h = Math.min(u.cacheWrite1h ?? 0, u.cacheWrite);
    return (
      (u.input * pr.input +
        u.output * pr.output +
        u.cacheRead * pr.cacheRead +
        (u.cacheWrite - w1h) * pr.cacheWrite +
        w1h * cacheWrite1hPrice(pr)) /
      1e6
    );
  }

  /** USD per token to write the cache with the given lifetime. */
  writeRate(model: string, ttl: '5m' | '1h'): number | undefined {
    const pr = this.lookup(model);
    if (!pr) return undefined;
    return (ttl === '1h' ? cacheWrite1hPrice(pr) : pr.cacheWrite) / 1e6;
  }

  /** USD per token to read cached context. */
  readRate(model: string): number | undefined {
    const pr = this.lookup(model);
    return pr ? pr.cacheRead / 1e6 : undefined;
  }

  /** What re-sending `tokens` of already-cached context costs on this model. */
  carryCost(model: string, tokens: number): number | undefined {
    const pr = this.lookup(model);
    return pr ? (tokens * pr.cacheRead) / 1e6 : undefined;
  }
}
