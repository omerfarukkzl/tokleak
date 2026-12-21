import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Where tokleak keeps its config, guard state, events and backups. Local only. */
export function tokleakHome(): string {
  return process.env.TOKLEAK_HOME ?? join(homedir(), '.tokleak');
}

export interface ResumeGuardConfig {
  enabled: boolean;
  /** Block only when re-writing the context would cost at least this much (USD). */
  minUsd: number;
  /** For models without a known price: block when the context is at least this many tokens. */
  minTokens: number;
}

/** G3: replace long tool outputs with head, tail and error lines; the full text goes to a file. */
export interface TrimGuardConfig {
  enabled: boolean;
  /** Trim outputs of at least this many tokens (~4 chars each). */
  minTokens: number;
  headLines: number;
  tailLines: number;
  /** Lines from the middle that look like errors, kept in addition to head and tail. */
  maxErrorLines: number;
}

/** G4: deny re-reading a file that has not changed since it was read in this context. */
export interface RereadGuardConfig {
  enabled: boolean;
  /** Only files (or ranges) of at least this many tokens; small re-reads cost less than a denial. */
  minTokens: number;
}

/** G5: tell the agent to change approach after the same command failed this many times. */
export interface RetryGuardConfig {
  enabled: boolean;
  failures: number;
}

export const PLAN_IDS = ['none', 'pro', 'max5x', 'max20x', 'custom'] as const;

/** The user's subscription, for the plan-limit estimate. `budgetUsd` 0 means no percentage. */
export interface PlanConfig {
  id: (typeof PLAN_IDS)[number];
  /** API-equivalent cost the user treats as a full 5-hour window (USD). */
  budgetUsd: number;
}

export interface Config {
  guards: { resume: ResumeGuardConfig; trim: TrimGuardConfig; reread: RereadGuardConfig; retry: RetryGuardConfig };
  plan: PlanConfig;
}

export const DEFAULT_CONFIG: Config = {
  guards: {
    resume: { enabled: true, minUsd: 1, minTokens: 150_000 },
    trim: { enabled: true, minTokens: 4000, headLines: 60, tailLines: 60, maxErrorLines: 40 },
    reread: { enabled: true, minTokens: 2000 },
    retry: { enabled: true, failures: 3 },
  },
  plan: { id: 'none', budgetUsd: 0 },
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

export async function readJson(file: string): Promise<Obj | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  if (!text.trim()) return {};
  const v = JSON.parse(text) as unknown;
  if (!isObj(v)) throw new Error(`${file} is not a JSON object`);
  return v;
}

/** Writes through a temp file so a crash never leaves half a settings file. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tokleak-tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

/** Copies each default key, taking the user's value when it has the same type. */
function merge<T extends object>(defaults: T, raw: unknown): T {
  const src = isObj(raw) ? raw : {};
  const out = { ...defaults } as Record<string, unknown>;
  for (const [k, d] of Object.entries(defaults)) if (typeof src[k] === typeof d) out[k] = src[k];
  return out as T;
}

function loadPlan(raw: unknown): PlanConfig {
  const p = merge(DEFAULT_CONFIG.plan, raw);
  const id = (PLAN_IDS as readonly string[]).includes(p.id) ? p.id : DEFAULT_CONFIG.plan.id;
  return { id, budgetUsd: Number.isFinite(p.budgetUsd) && p.budgetUsd >= 0 ? p.budgetUsd : 0 };
}

export async function loadConfig(home = tokleakHome()): Promise<Config> {
  const raw = (await readJson(join(home, 'config.json')).catch(() => undefined)) ?? {};
  const guards = isObj(raw.guards) ? raw.guards : {};
  const d = DEFAULT_CONFIG.guards;
  return {
    guards: {
      resume: merge(d.resume, guards.resume),
      trim: merge(d.trim, guards.trim),
      reread: merge(d.reread, guards.reread),
      retry: merge(d.retry, guards.retry),
    },
    plan: loadPlan(raw.plan),
  };
}

export async function saveConfig(config: Config, home = tokleakHome()): Promise<void> {
  await writeJson(join(home, 'config.json'), config);
}

/** What the `SessionStart` hook saw when a session was resumed. */
export interface ResumeInfo {
  /** When the hook ran (ms). */
  at: number;
  secondsSinceLastResponse?: number;
  contextTokens?: number;
  cacheLikelyExpired?: boolean;
  estimatedCacheWriteUsd?: number;
}

export interface SessionState {
  resume?: ResumeInfo;
  /** Timestamp of the last response the resume guard already warned about. */
  warnedFor?: string;
}

const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');

const stateFile = (home: string, sessionId: string) => join(home, 'state', `${safe(sessionId)}.json`);

export async function loadState(sessionId: string, home = tokleakHome()): Promise<SessionState> {
  const raw = await readJson(stateFile(home, sessionId)).catch(() => undefined);
  return (raw ?? {}) as SessionState;
}

export async function saveState(sessionId: string, state: SessionState, home = tokleakHome()): Promise<void> {
  await writeJson(stateFile(home, sessionId), state);
}

export type GuardName = 'resume' | 'trim' | 'reread' | 'retry';

export interface GuardEvent {
  ts: string;
  guard: GuardName;
  action: 'block' | 'trim' | 'deny' | 'context';
  sessionId: string;
  /** Context tokens involved: re-written (resume), kept out (trim, reread) or the failing command's output. */
  tokens: number;
  usd?: number;
  idleSeconds?: number;
  tool?: string;
  /** File path (reread), saved full output (trim) or command (retry). */
  detail?: string;
}

/**
 * Small per-key records for the tool guards (reads seen, failure counts). One file per key, so
 * hooks running in parallel for parallel tool calls never overwrite each other.
 */
export function keyDir(home: string, sessionId: string, kind: 'reads' | 'fails'): string {
  return join(home, 'state', `${safe(sessionId)}.${kind}`);
}

const keyFile = (dir: string, key: string) => join(dir, `${createHash('sha1').update(key).digest('hex').slice(0, 20)}.json`);

export async function getKey<T>(dir: string, key: string): Promise<T | undefined> {
  const raw = await readJson(keyFile(dir, key)).catch(() => undefined);
  return raw as T | undefined;
}

export async function putKey(dir: string, key: string, value: object): Promise<void> {
  await writeJson(keyFile(dir, key), value);
}

export async function dropKey(dir: string, key: string): Promise<void> {
  await rm(keyFile(dir, key), { force: true });
}

export async function clearKeys(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export async function appendEvent(event: GuardEvent, home = tokleakHome()): Promise<void> {
  await mkdir(home, { recursive: true });
  await appendFile(join(home, 'events.jsonl'), `${JSON.stringify(event)}\n`);
}

export async function readEvents(home = tokleakHome()): Promise<GuardEvent[]> {
  let text: string;
  try {
    text = await readFile(join(home, 'events.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out: GuardEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as GuardEvent);
    } catch {
      // skip corrupt line
    }
  }
  return out;
}

interface BackupEntry {
  original: string;
  /** Absent when the file did not exist before; undo then deletes it. */
  backup?: string;
}

/** Collects copies of files before they are changed, so `doctor --undo` can put them back. */
export class BackupSet {
  readonly dir: string;
  private readonly entries: BackupEntry[] = [];

  constructor(home = tokleakHome(), stamp = new Date().toISOString().replace(/[:.]/g, '-')) {
    this.dir = join(home, 'backups', stamp);
  }

  async save(file: string): Promise<void> {
    if (this.entries.some((e) => e.original === file)) return;
    await mkdir(this.dir, { recursive: true });
    const backup = join(this.dir, `${this.entries.length}-${file.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80)}`);
    try {
      await copyFile(file, backup);
      this.entries.push({ original: file, backup });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      this.entries.push({ original: file });
    }
    await writeJson(join(this.dir, 'manifest.json'), this.entries);
  }
}

/** Restores the most recent backup set and removes it. Returns the restored files. */
export async function undoLatest(home = tokleakHome()): Promise<string[] | undefined> {
  const root = join(home, 'backups');
  let sets: string[];
  try {
    sets = (await readdir(root)).sort();
  } catch {
    return undefined;
  }
  const latest = sets.at(-1);
  if (!latest) return undefined;
  const dir = join(root, latest);
  const raw = await readFile(join(dir, 'manifest.json'), 'utf8');
  const entries = JSON.parse(raw) as BackupEntry[];
  for (const e of entries) {
    if (e.backup) await copyFile(e.backup, e.original);
    else await rm(e.original, { force: true });
  }
  await rm(dir, { recursive: true, force: true });
  return entries.map((e) => e.original);
}
