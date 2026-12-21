import { DEFAULT_CONFIG, PLAN_IDS, type Config } from './guard/store';

type Obj = Record<string, unknown>;

/** Every key `tokleak config set` accepts: each guard field, plus the plan. */
export const CONFIG_KEYS: string[] = [
  ...Object.entries(DEFAULT_CONFIG.guards).flatMap(([g, fields]) => Object.keys(fields).map((f) => `guards.${g}.${f}`)),
  'plan.id',
  'plan.budgetUsd',
];

/** Smallest value per numeric key; everything else must be ≥ 0. */
const MIN: Record<string, number> = { 'guards.retry.failures': 1 };

function parseValue(key: string, raw: string, current: unknown): unknown {
  const bad = () => new Error(`Invalid value for ${key}: ${raw}`);
  if (key === 'plan.id') {
    if (!(PLAN_IDS as readonly string[]).includes(raw)) throw bad();
    return raw;
  }
  if (typeof current === 'boolean') {
    if (raw !== 'true' && raw !== 'false') throw bad();
    return raw === 'true';
  }
  const n = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < (MIN[key] ?? 0)) throw bad();
  return n;
}

/** Returns a copy of `config` with `key` set from its string form. Throws on unknown keys or bad values. */
export function setConfigValue(config: Config, key: string, raw: string): Config {
  if (!CONFIG_KEYS.includes(key)) throw new Error(`Unknown config key: ${key}`);
  const next = structuredClone(config) as unknown as Obj;
  const path = key.split('.');
  const field = path.pop()!;
  let target = next;
  for (const p of path) target = target[p] as Obj;
  target[field] = parseValue(key, raw, target[field]);
  return next as unknown as Config;
}
