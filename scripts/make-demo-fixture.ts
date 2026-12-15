// Regenerates test/fixtures/demo-session.jsonl, a synthetic transcript used by the README and CI smoke test.
// Run: node scripts/make-demo-fixture.ts  (Node >= 23 strips types natively)
import { writeFileSync } from 'node:fs';
import { ClaudeLog } from '../test/helpers/claudeLog.ts';

const file = '/home/dev/shop-api/src/checkout/cart.service.ts';
const log = new ClaudeLog('demo-session', '/home/dev/shop-api')
  .raw({ type: 'custom-title', customTitle: 'Fix flaky checkout test' })
  .user('fix the flaky checkout test')
  .assistant({ tools: [{ name: 'Bash', input: { command: 'npm test' } }] }).results(96_000)
  .assistant({ tools: [{ name: 'Read', input: { file_path: file } }] }).results(18_000)
  .assistant({ tools: [{ name: 'Grep', input: { pattern: 'applyDiscount' } }] }).results(900)
  .assistant({ tools: [{ name: 'Read', input: { file_path: file } }] }).results(18_000)
  .assistant({ tools: [{ name: 'mcp__postgres__query', input: { query: 'select * from orders' } }] }).results(52_000)
  .assistant({ tools: [{ name: 'Edit', input: { file_path: file } }] }).results(80)
  .assistant()
  .turns(60);

writeFileSync(new URL('../test/fixtures/demo-session.jsonl', import.meta.url), log.toString());
