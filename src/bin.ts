import { main } from './cli';

// Set exitCode instead of calling process.exit(): exiting early truncates large output
// written to a pipe (e.g. `tokleak --json | jq`).
main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`tokleak: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
