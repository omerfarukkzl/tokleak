import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

export interface Config {
  guards: { resume: ResumeGuardConfig };
}

export const DEFAULT_CONFIG: Config = {
  guards: { resume: { enabled: true, minUsd: 1, minTokens: 150_000 } },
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
  const tmp = `${file}.tokleak-tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

export async function loadConfig(home = tokleakHome()): Promise<Config> {
  const raw = (await readJson(join(home, 'config.json')).catch(() => undefined)) ?? {};
  const guards = isObj(raw.guards) ? raw.guards : {};
  const resume = isObj(guards.resume) ? guards.resume : {};
  const d = DEFAULT_CONFIG.guards.resume;
  return {
    guards: {
      resume: {
        enabled: typeof resume.enabled === 'boolean' ? resume.enabled : d.enabled,
        minUsd: typeof resume.minUsd === 'number' ? resume.minUsd : d.minUsd,
        minTokens: typeof resume.minTokens === 'number' ? resume.minTokens : d.minTokens,
      },
    },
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

const stateFile = (home: string, sessionId: string) =>
  join(home, 'state', `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);

export async function loadState(sessionId: string, home = tokleakHome()): Promise<SessionState> {
  const raw = await readJson(stateFile(home, sessionId)).catch(() => undefined);
  return (raw ?? {}) as SessionState;
}

export async function saveState(sessionId: string, state: SessionState, home = tokleakHome()): Promise<void> {
  await writeJson(stateFile(home, sessionId), state);
}

export interface GuardEvent {
  ts: string;
  guard: 'resume';
  action: 'block';
  sessionId: string;
  tokens: number;
  usd?: number;
  idleSeconds: number;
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
