// Stands in for the Command Code command line in tests. Each call plays the next
// step of a scenario, so the pipeline can be tested without any model.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

const file = process.env.GOAT_FAKE;
const scenario = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const readOnly = args.includes('--plan');
const prompt = readFileSync(0, 'utf8');
const isReview = prompt.startsWith('You are reviewing');

const steps = (isReview ? scenario.reviews : scenario.writes) ?? [];
const counter = `${file}.${isReview ? 'reviews' : 'writes'}`;
const call = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(call + 1));
const step = steps[call] ?? steps.at(-1) ?? {};

appendFileSync(`${file}.calls`, `${JSON.stringify({
  model: value('-m'),
  session: value('--session'),
  readOnly,
  prompt,
})}\n`);

if (step.hang) {
  writeFileSync(`${file}.pid`, String(process.pid));
  setTimeout(() => {}, 600_000);
} else if (step.status === 'failed') {
  console.error(step.error ?? 'failed');
  process.exit(1);
} else {
  for (const [path, content] of Object.entries(step.edit ?? {})) {
    const target = isAbsolute(path) ? path : join(process.cwd(), path);
    if (content === null) rmSync(target, { force: true });
    else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  console.log(JSON.stringify({ type: 'event', note: 'working' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    sessionId: `session-${call}`,
    usage: { inputTokens: 10, outputTokens: 1 },
    finalText: step.message ?? (isReview ? 'VERDICT: APPROVE' : 'done'),
  }));
}
