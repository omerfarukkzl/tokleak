import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJsonl } from '../jsonl';
import { estimateTokens, type ModelRequest, type Session, type ToolCall, type Usage } from '../model';
import type { DiscoverOptions, SessionFile } from './claude';

/** `$CODEX_HOME` or `~/.codex`. */
export const codexHome = (): string => process.env.CODEX_HOME || join(homedir(), '.codex');

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Reads `session_meta` from the first lines of a rollout file without parsing all of it. */
async function readMeta(file: string): Promise<{ id?: string; cwd?: string } | undefined> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      try {
        const d = JSON.parse(line) as Obj;
        if (d.type === 'session_meta') {
          const p = obj(d.payload);
          const id = str(p?.id) ?? str(p?.session_id);
          const cwd = str(p?.cwd);
          return { ...(id ? { id } : {}), ...(cwd ? { cwd } : {}) };
        }
      } catch {
        // partial line at the end of the buffer
      }
    }
  } finally {
    await fh.close();
  }
  return undefined;
}

/** True when the file starts like a Codex rollout (has `session_meta`). */
export const isCodexRollout = async (file: string): Promise<boolean> => (await readMeta(file).catch(() => undefined)) !== undefined;

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
}

/** Rollout files under `<root>/sessions`, newest first. */
export async function discoverCodexSessions(root = codexHome(), opts: DiscoverOptions = {}): Promise<SessionFile[]> {
  const files: string[] = [];
  await walk(join(root, 'sessions'), files);
  const out: SessionFile[] = [];
  for (const file of files) {
    const s = await stat(file);
    if (opts.sinceMs && s.mtimeMs < opts.sinceMs) continue;
    if (opts.cwd && (await readMeta(file))?.cwd !== opts.cwd) continue;
    out.push({ file, mtimeMs: s.mtimeMs, agent: 'codex' });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Pulls the shell command out of a tool call: `exec_command` arguments or the `exec` tool's script. */
export function codexCommand(name: string, input: Obj, raw?: string): string | undefined {
  const direct = str(input.cmd) ?? str(input.command) ?? (Array.isArray(input.command) ? input.command.join(' ') : undefined);
  if (direct) return direct;
  if (raw && name === 'exec') {
    // `exec` runs a JS script that calls tools.exec_command({ cmd: "…" }) (key quoted or not).
    const m = /["']?\bcmd["']?\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(raw);
    if (m) return m[2]!.replace(/\\(["'`\\])/g, '$1').replace(/\\n/g, '\n');
  }
  return undefined;
}

const outputText = (o: unknown): string => {
  if (typeof o === 'string') return o;
  if (Array.isArray(o)) return o.map((x) => str(obj(x)?.text) ?? '').join('');
  return '';
};

/** Non-zero exit codes in the formats Codex writes. */
export function codexFailed(text: string): boolean {
  const head = text.slice(0, 2000);
  const m = /"exit_code"\s*:\s*(-?\d+)/.exec(head) ?? /Process exited with code (-?\d+)/.exec(head) ?? /Exit code:?\s*(-?\d+)/i.exec(head);
  return m ? m[1] !== '0' : false;
}

const toUsage = (u: Obj | undefined): Usage => {
  const cached = num(u?.cached_input_tokens);
  const write = num(u?.cache_write_input_tokens);
  return {
    // OpenAI counts cached (and cache-written) tokens inside input_tokens.
    input: Math.max(0, num(u?.input_tokens) - cached - write),
    output: num(u?.output_tokens),
    cacheRead: cached,
    cacheWrite: write,
  };
};

export async function parseCodexSession(file: string): Promise<Session> {
  const requests: ModelRequest[] = [];
  const toolCalls: ToolCall[] = [];
  const byCallId = new Map<string, ToolCall>();
  const compactions: number[] = [];
  let id: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;
  let model = 'unknown';
  let lastTotal = -1;

  for await (const d of readJsonl(file)) {
    const ts = str(d.timestamp);
    if (ts) {
      startedAt ??= ts;
      endedAt = ts;
    }
    const p = obj(d.payload);
    if (!p) continue;

    if (d.type === 'session_meta') {
      id ??= str(p.id) ?? str(p.session_id);
      cwd ??= str(p.cwd);
    } else if (d.type === 'turn_context') {
      model = str(p.model) ?? model;
    } else if (d.type === 'compacted') {
      if (compactions.at(-1) !== requests.length) compactions.push(requests.length);
    } else if (d.type === 'event_msg' && p.type === 'token_count') {
      const info = obj(p.info);
      // The same count is sometimes logged twice; a new request always moves the running total.
      const total = num(obj(info?.total_token_usage)?.total_tokens);
      const last = obj(info?.last_token_usage);
      if (!last || total === lastTotal) continue;
      lastTotal = total;
      const index = requests.length;
      const req: ModelRequest = { index, id: `${id ?? file}#${index}`, model, usage: toUsage(last) };
      if (ts) req.timestamp = ts;
      requests.push(req);
    } else if (d.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
      const name = str(p.name) ?? 'unknown';
      const raw = str(p.arguments) ?? str(p.input);
      let input: Obj = {};
      if (p.type === 'function_call' && raw) {
        try {
          input = obj(JSON.parse(raw)) ?? {};
        } catch {
          input = { arguments: raw };
        }
      }
      const command = codexCommand(name, input, raw);
      // An `exec` script that only calls one tool (apply_patch, write_stdin, …) is that tool.
      let callName = name;
      if (!command && name === 'exec' && raw) {
        const used = new Set([...raw.matchAll(/\btools\.(\w+)\s*\(/g)].map((m) => m[1]!));
        if (used.size === 1) callName = [...used][0]!;
      }
      if (command) input = { ...input, command };
      else if (p.type === 'custom_tool_call' && raw) input = { input: raw };
      const call: ToolCall = {
        id: str(p.call_id) ?? str(p.id) ?? `${file}:${toolCalls.length}`,
        name: callName,
        input,
        requestIndex: requests.length,
        resultChars: 0,
        resultTokens: 0,
        isError: false,
      };
      toolCalls.push(call);
      byCallId.set(call.id, call);
    } else if (d.type === 'response_item' && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')) {
      const call = byCallId.get(str(p.call_id) ?? '');
      if (!call) continue;
      const text = outputText(p.output);
      call.resultChars += text.length;
      call.resultTokens += estimateTokens(text.length);
      call.isError ||= codexFailed(text);
    }
  }

  const session: Session = { id: id ?? file, agent: 'codex', file, requests, toolCalls, compactions };
  if (cwd) session.project = cwd;
  if (startedAt) session.startedAt = startedAt;
  if (endedAt) session.endedAt = endedAt;
  return session;
}
