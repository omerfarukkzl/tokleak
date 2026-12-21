import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { analyze, DETECTORS } from './analyze';
import { runSubcommand, SUBCOMMANDS } from './commands';
import { loadSessions, type AgentFilter } from './load';
import { DEFAULT_PRICES, PriceBook, type Price } from './pricing';
import { renderTerminal } from './report/terminal';

export const VERSION = '0.8.0';

const HELP = `tokleak ${VERSION}: find out why your coding agent burned tokens (Claude Code, Codex CLI)

Usage
  npx tokleak [options]          report: where your tokens went and why
  npx tokleak doctor             propose setup changes for the waste found (--apply to make them)
  npx tokleak guard install      warn before a prompt re-writes an expired cache (Claude Code)
  npx tokleak statusline         status line: context, cache time left, cost (Claude Code)
  npx tokleak gain               what the guards saved, and before vs after install
  npx tokleak usage              5-hour window and 7-day usage, cache time left (--json for UIs)
  npx tokleak config get|set     read or change guard thresholds and the plan setting

Options
  --all              analyze every project, not just the current directory
  --since <dur>      only sessions active within this window (default 7d; e.g. 24h, 30d)
  --agent <name>     claude, codex or all (default all)
  --session <file>   analyze one transcript file (repeatable; Codex rollouts are detected)
  --top <n>          patterns (or findings with --flat) to show (default 10)
  --flat             list individual findings instead of grouping them by pattern
  --detectors <ids>  comma-separated subset of: ${Object.keys(DETECTORS).join(', ')}
  --no-subagents     ignore subagent transcripts
  --redact           hide paths, command arguments and session titles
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

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  color: boolean;
  /** Hook and status line input; process.stdin when omitted. */
  stdin?: NodeJS.ReadableStream;
  /** Asks a yes/no question; reads the terminal when omitted. */
  confirm?: (question: string) => Promise<boolean>;
}

const defaultIo = (): Io => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  color: process.stdout.isTTY === true && !process.env.NO_COLOR,
});

export async function main(argv = process.argv.slice(2), io: Io = defaultIo()): Promise<number> {
  const sub = argv[0];
  if (sub && (SUBCOMMANDS as readonly string[]).includes(sub)) return runSubcommand(sub, argv.slice(1), io);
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
      redact: { type: 'boolean', default: false },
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
  const sessions = await loadSessions({
    agent: agent as AgentFilter,
    sinceMs: parseDuration(values.since),
    ...(values.all ? {} : { cwd: io.cwd }),
    ...(values.session?.length ? { sessionFiles: values.session } : {}),
    ...(values['claude-dir'] ? { claudeDir: values['claude-dir'] } : {}),
    ...(values['codex-dir'] ? { codexDir: values['codex-dir'] } : {}),
    subagents: !values['no-subagents'],
    onFallback: () => io.err('No sessions for this directory; showing all projects.\n'),
  });

  let prices = new PriceBook();
  if (values.pricing) {
    const custom = JSON.parse(await readFile(values.pricing, 'utf8')) as Record<string, Price>;
    prices = new PriceBook({ ...DEFAULT_PRICES, ...custom });
  }

  const report = analyze(sessions, {
    prices,
    redact: values.redact,
    ...(values.detectors ? { detectors: values.detectors.split(',').map((s) => s.trim()) } : {}),
  });

  if (values.json) io.out(`${JSON.stringify({ schema: 1, version: VERSION, ...report }, null, 2)}\n`);
  else {
    io.out(
      renderTerminal(report, {
        color: io.color,
        top: Math.max(1, Number(values.top) || 10),
        flat: values.flat,
        redact: values.redact,
      }),
    );
  }
  return 0;
}
