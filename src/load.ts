import { claudeHome, discoverClaudeSessions, parseClaudeSession, type DiscoverOptions, type SessionFile } from './adapters/claude';
import { codexHome, discoverCodexSessions, isCodexRollout, parseCodexSession } from './adapters/codex';
import type { Session } from './model';

export type AgentFilter = 'all' | 'claude' | 'codex';

export interface LoadOptions {
  agent: AgentFilter;
  /** Only sessions active within this many ms. */
  sinceMs: number;
  /** Limit to this project directory; falls back to all projects when it has none. */
  cwd?: string;
  sessionFiles?: string[];
  claudeDir?: string;
  codexDir?: string;
  subagents?: boolean;
  /** Called when falling back from the project to all projects. */
  onFallback?: () => void;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Codex rollouts start with a `session_meta` line; everything else is read as Claude Code. */
async function sniffAgent(file: string): Promise<'codex' | 'claude-code'> {
  return (await isCodexRollout(file)) ? 'codex' : 'claude-code';
}

export async function loadSessions(o: LoadOptions): Promise<Session[]> {
  let files: SessionFile[];
  if (o.sessionFiles?.length) {
    files = await Promise.all(o.sessionFiles.map(async (file) => ({ file, mtimeMs: 0, agent: await sniffAgent(file) })));
  } else {
    const discover = async (opts: DiscoverOptions) => [
      ...(o.agent !== 'codex' ? await discoverClaudeSessions(o.claudeDir ?? claudeHome(), opts) : []),
      ...(o.agent !== 'claude' ? await discoverCodexSessions(o.codexDir ?? codexHome(), opts) : []),
    ];
    const opts = { sinceMs: Date.now() - o.sinceMs };
    files = await discover(o.cwd ? { ...opts, cwd: o.cwd } : opts);
    if (files.length === 0 && o.cwd) {
      o.onFallback?.();
      files = await discover(opts);
    }
  }
  if (o.subagents === false) files = files.filter((f) => !f.parentId);
  return mapLimit(files, 8, (f) => (f.agent === 'codex' ? parseCodexSession(f.file) : parseClaudeSession(f.file, f.parentId)));
}
