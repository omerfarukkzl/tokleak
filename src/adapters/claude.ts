import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { readJsonl } from '../jsonl';
import { estimateTokens, type AgentKind, type ModelRequest, type Session, type ToolCall, type Usage } from '../model';

/** Tokens an image costs in context; logs keep only base64, so use a typical value. */
const IMAGE_TOKENS = 1600;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
}

/** Claude Code stores each project's sessions under its cwd with every non-alphanumeric char turned into `-`. */
export const encodeProjectDir = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

export interface SessionFile {
  file: string;
  mtimeMs: number;
  size?: number;
  /** Which agent wrote the file; Claude Code when omitted. */
  agent?: AgentKind;
  parentId?: string;
}

export interface DiscoverOptions {
  /** Only sessions started in this directory. */
  cwd?: string;
  /** Only files modified after this time. */
  sinceMs?: number;
}

/** Lists main session files and subagent files, newest first. */
export async function discoverClaudeSessions(root = claudeHome(), opts: DiscoverOptions = {}): Promise<SessionFile[]> {
  const projectsDir = join(root, 'projects');
  let projects: string[];
  try {
    projects = await readdir(projectsDir);
  } catch {
    return [];
  }
  if (opts.cwd) {
    const want = encodeProjectDir(opts.cwd);
    projects = projects.filter((p) => p === want);
  }
  const out: SessionFile[] = [];
  const add = async (file: string, parentId?: string) => {
    const s = await stat(file);
    if (opts.sinceMs && s.mtimeMs < opts.sinceMs) return;
    out.push(parentId ? { file, mtimeMs: s.mtimeMs, size: s.size, parentId } : { file, mtimeMs: s.mtimeMs, size: s.size });
  };
  for (const p of projects) {
    const dir = join(projectsDir, p);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) await add(join(dir, e.name));
      else if (e.isDirectory()) {
        const sub = join(dir, e.name, 'subagents');
        try {
          for (const f of await readdir(sub)) if (f.endsWith('.jsonl')) await add(join(sub, f), e.name);
        } catch {
          // no subagents
        }
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const resultSize = (content: unknown): number => {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const b of content) {
    const block = obj(b);
    if (!block) continue;
    if (block.type === 'text') chars += str(block.text)?.length ?? 0;
    else if (block.type === 'image') chars += IMAGE_TOKENS * 4;
  }
  return chars;
};

/** Parses one Claude Code JSONL transcript into a normalized Session. */
export async function parseClaudeSession(file: string, parentId?: string): Promise<Session> {
  const requests: ModelRequest[] = [];
  const byMessageId = new Map<string, number>();
  const toolCalls = new Map<string, ToolCall>();
  const compactions: number[] = [];
  let id = basename(file, '.jsonl');
  let project: string | undefined;
  let title: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;

  for await (const d of readJsonl(file)) {
    const ts = str(d.timestamp);
    if (ts) {
      startedAt ??= ts;
      endedAt = ts;
    }
    if (!project && str(d.cwd)) project = str(d.cwd);
    if (str(d.sessionId) && !parentId) id = str(d.sessionId)!;
    if (str(d.customTitle)) title = str(d.customTitle);
    if (d.isSidechain === true && !parentId) continue; // legacy in-file subagent turns

    if (d.isCompactSummary === true || (d.type === 'system' && d.subtype === 'compact_boundary')) {
      if (compactions.at(-1) !== requests.length) compactions.push(requests.length);
      continue;
    }

    const msg = obj(d.message);
    if (!msg) continue;

    if (d.type === 'assistant') {
      const model = str(msg.model) ?? 'unknown';
      if (model === '<synthetic>') continue; // client-side error placeholder, not billed
      const mid = str(msg.id) ?? str(d.requestId) ?? str(d.uuid) ?? String(requests.length);
      let index = byMessageId.get(mid);
      const u = obj(msg.usage);
      const usage: Usage = {
        input: num(u?.input_tokens),
        output: num(u?.output_tokens),
        cacheRead: num(u?.cache_read_input_tokens),
        cacheWrite: num(u?.cache_creation_input_tokens),
      };
      const w1h = num(obj(u?.cache_creation)?.ephemeral_1h_input_tokens);
      if (w1h > 0) usage.cacheWrite1h = w1h;
      if (index === undefined) {
        index = requests.length;
        byMessageId.set(mid, index);
        requests.push(ts ? { index, id: mid, model, usage, timestamp: ts } : { index, id: mid, model, usage });
      } else {
        // One response is split over several lines; each repeats usage. Keep the largest values.
        const prev = requests[index]!.usage;
        requests[index]!.usage = {
          input: Math.max(prev.input, usage.input),
          output: Math.max(prev.output, usage.output),
          cacheRead: Math.max(prev.cacheRead, usage.cacheRead),
          cacheWrite: Math.max(prev.cacheWrite, usage.cacheWrite),
        };
        const w = Math.max(prev.cacheWrite1h ?? 0, usage.cacheWrite1h ?? 0);
        if (w > 0) requests[index]!.usage.cacheWrite1h = w;
      }
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const b of content) {
        const block = obj(b);
        if (block?.type !== 'tool_use') continue;
        const tid = str(block.id);
        if (!tid || toolCalls.has(tid)) continue;
        toolCalls.set(tid, {
          id: tid,
          name: str(block.name) ?? 'unknown',
          input: obj(block.input) ?? {},
          requestIndex: index,
          resultChars: 0,
          resultTokens: 0,
          isError: false,
        });
      }
    } else if (d.type === 'user' && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        const block = obj(b);
        if (block?.type !== 'tool_result') continue;
        const call = toolCalls.get(str(block.tool_use_id) ?? '');
        if (!call) continue;
        call.resultChars = resultSize(block.content);
        call.resultTokens = estimateTokens(call.resultChars);
        call.isError = block.is_error === true;
      }
    }
  }

  const session: Session = {
    id,
    agent: 'claude-code',
    file,
    requests,
    toolCalls: [...toolCalls.values()],
    compactions,
  };
  if (project) session.project = project;
  if (parentId) session.parentId = parentId;
  if (title) session.title = title;
  if (startedAt) session.startedAt = startedAt;
  if (endedAt) session.endedAt = endedAt;
  return session;
}

/** Display name for a session's project: the last path segment of its cwd. */
export const projectName = (s: Session): string =>
  s.project ? basename(s.project) : basename(dirname(s.parentId ? dirname(dirname(s.file)) : s.file));
