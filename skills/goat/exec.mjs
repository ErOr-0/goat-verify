// Runs one shell command with a time limit and kills the whole process tree when
// the limit is reached. Used for worker models and for checks, so that a hung job
// cannot keep changing files after goat has given up on it.
// usage: node exec.mjs SPEC.json   (spec: command, cwd, input, timeoutMs, env, result)
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const LIMIT = 64 * 1024 * 1024;
let stdout = '';
let stderr = '';
let timedOut = false;
let spawnError = '';

const child = spawn(spec.command, {
  cwd: spec.cwd,
  shell: true,
  windowsHide: true,
  detached: process.platform !== 'win32',
  env: { ...process.env, ...spec.env },
});

child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', (chunk) => { if (stdout.length < LIMIT) stdout += chunk; });
child.stderr.on('data', (chunk) => { if (stderr.length < LIMIT) stderr += chunk; });
child.stdin.on('error', () => {});
child.stdin.end(spec.input ?? '');

function killTree() {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

const timer = setTimeout(() => {
  timedOut = true;
  killTree();
}, spec.timeoutMs);

child.on('error', (error) => { spawnError = error.message; });
child.on('close', (code) => {
  clearTimeout(timer);
  writeFileSync(spec.result, JSON.stringify({ code: code ?? -1, stdout, stderr: stderr + spawnError, timedOut }));
  process.exit(0);
});
