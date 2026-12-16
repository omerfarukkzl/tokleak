import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { claudeHome, discoverClaudeSessions, parseClaudeSession, type DiscoverOptions, type SessionFile } from './adapters/claude';
import { codexHome, discoverCodexSessions, isCodexRollout, parseCodexSession } from './adapters/codex';
import { analyze, DETECTORS } from './analyze';
import type { Session } from './model';
import { DEFAULT_PRICES, PriceBook, type Price } from './pricing';
import { renderTerminal } from './report/terminal';

export const VERSION = '0.3.0';

const HELP = `tokleak ${VERSION}: find out why your coding agent burned tokens (Claude Code, Codex CLI)

Usage
  npx tokleak [options]

Options
  --all              analyze every project, not just the current directory
  --since <dur>      only sessions active within this window (default 7d; e.g. 24h, 30d)
  --agent <name>     claude, codex or all (default all)
  --session <file>   analyze one transcript file (repeatable; Codex rollouts are detected)
  --top <n>          patterns (or findings with --flat) to show (default 10)
  --flat             list individual findings instead of grouping them by pattern
  --detectors <ids>  comma-separated subset of: ${Object.keys(DETECTORS).join(', ')}
  --no-subagents     ignore subagent transcripts
  --json             print the full report as JSON
  --pricing <file>   JSON map of model prefix -> {input, output, cacheRead, cacheWrite} USD/MTok
  --claude-dir <dir> Claude Code config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)
  --codex-dir <dir>  Codex home (default: $CODEX_HOME or ~/.codex)
  -v, --version
  -h, --help

Everything runs locally; tokleak never sends data anywhere.
`;

export function parseDuration(s: string): number {
  const m = /^(\d+)\s*(m|h|d|w)$/.exec(s.trim());
  if (!m) throw new Error(`Invalid duration: ${s} (use e.g. 30m, 24h, 7d, 2w)`);
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return Number(m[1]) * unit;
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

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  color: boolean;
}

const defaultIo = (): Io => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  color: process.stdout.isTTY === true && !process.env.NO_COLOR,
});

export async function main(argv = process.argv.slice(2), io: Io = defaultIo()): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      all: { type: 'boolean', default: false },
      since: { type: 'string', default: '7d' },
      session: { type: 'string', multiple: true },
      top: { type: 'string', default: '10' },
      detectors: { type: 'string' },
      'no-subagents': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      flat: { type: 'boolean', default: false },
      pricing: { type: 'string' },
      'claude-dir': { type: 'string' },
      'codex-dir': { type: 'string' },
      agent: { type: 'string', default: 'all' },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    io.out(HELP);
    return 0;
  }
  if (values.version) {
    io.out(`${VERSION}\n`);
    return 0;
  }

  const agent = values.agent;
  if (!['all', 'claude', 'codex'].includes(agent)) throw new Error(`Unknown agent: ${agent} (use claude, codex or all)`);
  let files: SessionFile[];
  if (values.session?.length) {
    files = await Promise.all(values.session.map(async (file) => ({ file, mtimeMs: 0, agent: await sniffAgent(file) })));
  } else {
    const discover = async (opts: DiscoverOptions) => [
      ...(agent !== 'codex' ? await discoverClaudeSessions(values['claude-dir'] ?? claudeHome(), opts) : []),
      ...(agent !== 'claude' ? await discoverCodexSessions(values['codex-dir'] ?? codexHome(), opts) : []),
    ];
    const opts = { sinceMs: Date.now() - parseDuration(values.since) };
    files = await discover(values.all ? opts : { ...opts, cwd: io.cwd });
    if (files.length === 0 && !values.all) {
      io.err('No sessions for this directory; showing all projects.\n');
      files = await discover(opts);
    }
  }
  if (values['no-subagents']) files = files.filter((f) => !f.parentId);

  const sessions: Session[] = await mapLimit(files, 8, (f) =>
    f.agent === 'codex' ? parseCodexSession(f.file) : parseClaudeSession(f.file, f.parentId),
  );

  let prices = new PriceBook();
  if (values.pricing) {
    const custom = JSON.parse(await readFile(values.pricing, 'utf8')) as Record<string, Price>;
    prices = new PriceBook({ ...DEFAULT_PRICES, ...custom });
  }

  const report = analyze(sessions, {
    prices,
    ...(values.detectors ? { detectors: values.detectors.split(',').map((s) => s.trim()) } : {}),
  });

  if (values.json) io.out(`${JSON.stringify({ version: VERSION, ...report }, null, 2)}\n`);
  else io.out(renderTerminal(report, { color: io.color, top: Math.max(1, Number(values.top) || 10), flat: values.flat }));
  return 0;
}
