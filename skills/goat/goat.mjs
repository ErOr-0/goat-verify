#!/usr/bin/env node
// Sends coding work to Command Code models and decides PASS / FAIL / BLOCKED from
// commands it runs itself. A model's own report never decides the verdict.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { judge, matches, TEST_GLOBS } from './gates.mjs';
import * as prompts from './prompts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const routing = JSON.parse(readFileSync(process.env.GOAT_ROUTING || join(HERE, 'routing.json'), 'utf8'));
const USAGE = `usage:
  goat run     --dir REPO --task FILE|TEXT [--tier small|standard|hard] [--kind bug|feature|refactor|chore|edit]
               [--repro CMD]... [--expect REGEX] [--check CMD]... [--scope GLOB]... [--design FILE]
               [--allow test-edits|config-edits|structural|slop:RULE]... [--link PATH]...
               [--fix RUN] [--in-place] [--no-apply] [--no-review]
               --fix RUN: an accepted run was wrong; --task then says what is wrong
  goat how     --dir REPO --question TEXT
  goat why     --dir REPO --question TEXT [--path FILE]...
  goat options --dir REPO --task FILE|TEXT
  goat doctor`;

class Stop extends Error {
  constructor(verdict, reason, extra = {}) {
    super(reason);
    this.verdict = verdict;
    this.extra = extra;
  }
}

const log = (message) => process.stderr.write(`[goat] ${message}\n`);
const tail = (text, lines = 50) => text.trimEnd().split('\n').slice(-lines).join('\n').slice(-4000);
const newId = () => `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
const readText = (value) => (existsSync(value) && statSync(value).isFile() ? readFileSync(value, 'utf8') : value);

// ---------------------------------------------------------------- git

function git(cwd, args, env = {}) {
  const run = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${(run.stderr || run.error?.message || '').trim()}`);
  return run.stdout;
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args).trim();
  } catch {
    return null;
  }
}

// The working folder as a git tree, including uncommitted and untracked files,
// without touching the real index.
function snapshot(root) {
  const index = resolve(root, git(root, ['rev-parse', '--git-path', 'index']).trim());
  const copy = join(tmpdir(), `goat-index-${process.pid}-${randomBytes(4).toString('hex')}`);
  if (existsSync(index)) {
    copyFileSync(index, copy);
    // An older timestamp makes git re-read files changed in the same second.
    const seconds = Math.floor(statSync(index).mtimeMs / 1000) - 1;
    utimesSync(copy, seconds, seconds);
  }
  try {
    git(root, ['add', '-A'], { GIT_INDEX_FILE: copy });
    return git(root, ['write-tree'], { GIT_INDEX_FILE: copy }).trim();
  } finally {
    rmSync(copy, { force: true });
  }
}

function commitOf(root, tree) {
  const head = tryGit(root, ['rev-parse', '-q', '--verify', 'HEAD']);
  const who = { NAME: 'goat', EMAIL: 'goat@localhost' };
  const env = {};
  for (const role of ['AUTHOR', 'COMMITTER']) {
    for (const [key, value] of Object.entries(who)) env[`GIT_${role}_${key}`] = value;
  }
  return git(root, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'goat snapshot'], env).trim();
}

const OWN_FILES = [':(exclude).goat', ':(exclude).commandcode'];

function changeBetween(root, from, to) {
  const range = ['--no-renames', '--no-color', '--no-ext-diff', from, to, '--', '.', ...OWN_FILES];
  const raw = git(root, ['diff', '--name-status', '-z', ...range]).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < raw.length; i += 2) files.push({ status: raw[i][0], path: raw[i + 1] });

  const added = [];
  const removed = [];
  let file = null;
  let line = 0;
  let inHunk = false;
  for (const text of git(root, ['diff', '--unified=0', ...range]).split('\n')) {
    if (text.startsWith('diff --git ')) inHunk = false;
    else if (!inHunk && (text.startsWith('+++ b/') || text.startsWith('--- a/'))) file = text.slice(6).replace(/\t$/, '').trimEnd();
    else if (text.startsWith('@@')) {
      line = Number(/\+(\d+)/.exec(text)[1]);
      inHunk = true;
    } else if (inHunk && text.startsWith('+')) added.push({ file, line: line++, text: text.slice(1).replace(/\r$/, '') });
    else if (inHunk && text.startsWith('-')) removed.push({ file, text: text.slice(1).replace(/\r$/, '') });
  }

  const read = (tree) => (path) => {
    try {
      return git(root, ['cat-file', 'blob', `${tree}:${path}`]);
    } catch {
      return null;
    }
  };
  return { files, added, removed, readBefore: read(from), readAfter: read(to), patch: git(root, ['diff', ...range]) };
}

function ignoreLocally(root) {
  const exclude = resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']).trim());
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!/^\.goat\/$/m.test(current)) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}.goat/\n`);
  }
}

// ---------------------------------------------------------------- workspace

// Workers run in a throwaway git worktree, so rejected work never reaches the
// user's folder. Ignored dependency folders are linked in so tests can run.
function openWorkspace(root, prefix, id, { inPlace, extraLinks }) {
  const startTree = snapshot(root);
  if (inPlace) {
    return {
      inPlace, startTree, root, dir: join(root, prefix),
      snapshot: () => snapshot(root), reset: () => {}, close: () => {},
    };
  }

  const path = join(tmpdir(), 'goat', id);
  mkdirSync(dirname(path), { recursive: true });
  git(root, ['worktree', 'add', '--detach', '--quiet', path, commitOf(root, startTree)]);
  mkdirSync(join(path, prefix), { recursive: true });

  const wanted = new Set(extraLinks);
  for (const base of new Set(['', prefix])) {
    for (const name of ['node_modules', '.venv', 'venv']) wanted.add(join(base, name));
  }
  const links = [...wanted]
    .map((name) => ({ name, source: join(root, name), target: join(path, name) }))
    .filter(({ name, source, target }) => existsSync(source) && !existsSync(target)
      && spawnSync('git', ['check-ignore', '-q', name], { cwd: root }).status === 0);

  const link = () => {
    for (const { source, target } of links) {
      if (existsSync(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      if (statSync(source).isDirectory()) symlinkSync(source, target, 'junction');
      else copyFileSync(source, target);
    }
  };
  // Links are removed before any git command that could delete through them.
  const unlink = () => {
    for (const { target } of links) {
      let stat;
      try {
        stat = lstatSync(target);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        try {
          rmdirSync(target);
        } catch {
          unlinkSync(target);
        }
      }
    }
  };
  const unlinked = (work) => {
    unlink();
    try {
      return work();
    } finally {
      link();
    }
  };
  link();

  return {
    inPlace, startTree, root: path, dir: join(path, prefix),
    snapshot: () => unlinked(() => snapshot(path)),
    reset: (tree) => unlinked(() => {
      git(path, ['reset', '--hard', '--quiet', commitOf(root, tree)]);
      git(path, ['clean', '-fdq']);
      mkdirSync(join(path, prefix), { recursive: true });
    }),
    close: () => {
      unlink();
      if (tryGit(root, ['worktree', 'remove', '--force', path]) === null) log(`could not remove ${path}`);
      tryGit(root, ['worktree', 'prune']);
    },
  };
}

// Copies a passed change into the user's folder, or nothing at all if any of the
// files changed there while the job ran.
function applyBack(root, ws, tree) {
  const { files } = changeBetween(root, ws.startTree, tree);
  const conflicts = files.filter(({ path }) => {
    const now = existsSync(join(root, path)) ? tryGit(root, ['hash-object', `--path=${path}`, join(root, path)]) : null;
    return now !== tryGit(root, ['rev-parse', '-q', '--verify', `${ws.startTree}:${path}`]);
  });
  if (conflicts.length) return conflicts.map((file) => file.path);
  for (const { status, path } of files) {
    if (status === 'D') rmSync(join(root, path), { force: true });
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      copyFileSync(join(ws.root, path), join(root, path));
    }
  }
  return [];
}

// ---------------------------------------------------------------- processes

// Runs a command through exec.mjs, which enforces the time limit for the whole tree.
function runProcess(spec) {
  const folder = mkdtempSync(join(tmpdir(), 'goat-exec-'));
  const specFile = join(folder, 'spec.json');
  const resultFile = join(folder, 'result.json');
  writeFileSync(specFile, JSON.stringify({ ...spec, result: resultFile }));
  try {
    spawnSync(process.execPath, [join(HERE, 'exec.mjs'), specFile], { stdio: 'ignore' });
    return JSON.parse(readFileSync(resultFile, 'utf8'));
  } catch (error) {
    return { code: -1, stdout: '', stderr: `could not run: ${error.message}`, timedOut: false };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function shell(command, cwd) {
  const run = runProcess({
    command,
    cwd,
    timeoutMs: routing.commandTimeoutMinutes * 60_000,
    env: { CI: process.env.CI ?? 'true' },
  });
  const output = `${run.stdout}${run.stderr}`;
  const missing = run.code === 127 || run.code === 9009
    || /is not recognized as an internal or external command|: command not found/.test(output);
  return { command, ok: run.code === 0 && !run.timedOut, code: run.code, output, broken: run.timedOut || missing };
}

// One Command Code run. The prompt goes in through stdin, so its length does not matter.
const WORKER_COMMAND = () => process.env.GOAT_WORKER_CMD || 'command-code';

function worker({ dir, model, prompt, session, readOnly, promptFile, timeoutMinutes = routing.workerTimeoutMinutes }) {
  writeFileSync(promptFile, prompt);
  const flags = ['-p', '-m', `"${model}"`, '-t', '--skip-onboarding', '--output-format', 'json', readOnly ? '--plan' : '--yolo'];
  if (session) flags.push('--session', session);
  const run = runProcess({
    command: [WORKER_COMMAND(), ...flags].join(' '),
    cwd: dir,
    input: prompt,
    timeoutMs: timeoutMinutes * 60_000,
  });
  if (run.timedOut) return { status: 'failed', error: `${model} did not finish within ${timeoutMinutes} minutes` };
  const result = run.stdout.split('\n').filter((line) => line.startsWith('{'))
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((event) => event?.type === 'result').at(-1);
  if (!result || result.subtype !== 'success') {
    return { status: 'failed', error: tail(run.stderr || run.stdout || 'no result', 15) };
  }
  return { status: 'completed', session_id: result.sessionId, message: result.finalText ?? '', usage: result.usage };
}

// A repro command written by a model must be a plain test run.
export function safeRepro(command) {
  const runner = /^(node|npm|npx|pnpm|yarn|bun|deno|dotnet|go|pytest|python|python3|py|cargo|mvn|gradle|make|vitest|jest|bundle|php|swift|\.[\\/]gradlew(?:\.bat)?)(?:\.cmd|\.exe)?\s/i.exec(command);
  if (!runner || /[;&|<>`\r\n]|\$\(/.test(command)) return false;
  return !(/^(node|bun|deno|python|python3|py|php)$/i.test(runner[1]) && /\s(-e|-c|-p|-r|--eval|--print)(\s|=|$)/.test(command));
}

function preferences(root) {
  const parts = [];
  for (const base of [join(root, '.commandcode', 'taste'), join(homedir(), '.commandcode', 'taste')]) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base, { recursive: true })) {
      if (String(name).endsWith('.md')) parts.push(readFileSync(join(base, String(name)), 'utf8'));
    }
  }
  return parts.join('\n').slice(0, 6000);
}

// ---------------------------------------------------------------- pipeline

// Tries a step on the chosen tier, feeds problems back, then moves up a tier.
function drive(job, { stage, base, first, evaluate }) {
  const history = [];
  let ranAtLeastOnce = false;
  for (const [index, tier] of job.tiers.entries()) {
    if (index > 0) job.ws.reset(base);
    const model = routing.tiers[tier].writer;
    let session = null;
    let problems = [];
    for (let attempt = 1; attempt <= routing.attemptsPerTier; attempt++) {
      log(`${stage}: ${tier} tier, ${model}, attempt ${attempt}`);
      const result = job.call({
        model,
        session,
        prompt: session ? prompts.retry(problems) : first(history.slice(-4).join('\n')),
      });
      const entry = { stage, tier, model, attempt, status: result.status };
      job.attempts.push(entry);
      if (result.status !== 'completed') {
        entry.problems = [String(result.error ?? result.status).slice(0, 300)];
        break;
      }
      ranAtLeastOnce = true;
      session = result.session_id;
      const gaveUp = /^\W*BLOCKED:\s*(.+)$/m.exec(result.message ?? '');
      if (gaveUp) throw new Stop('BLOCKED', `${model} could not do it: ${gaveUp[1].trim()}`);
      const outcome = evaluate({ result, tier, attemptsLeft: routing.attemptsPerTier - attempt });
      if (outcome.done) return outcome.done;
      problems = outcome.problems;
      entry.problems = problems.map((problem) => problem.split('\n')[0].slice(0, 200)).slice(0, 6);
      history.push(`- ${model}: ${problems.join(' | ').slice(0, 1500)}`);
    }
  }
  if (!ranAtLeastOnce) throw new Stop('BLOCKED', 'no worker model could be run; see attempts, or run "goat doctor"');
  throw new Stop('FAIL', `${stage}: every attempt was rejected`);
}

function run(options) {
  if (!options.task) throw new Stop('BLOCKED', 'no --task given');
  const dir = resolve(options.dir);
  const root = tryGit(dir, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Stop('BLOCKED', `${dir} is not in a git repository. Run "git init" and make one commit first.`);
  const prefix = git(dir, ['rev-parse', '--show-prefix']).trim();

  const kind = options.kind ?? 'bug';
  if (!['bug', 'feature', 'refactor', 'chore', 'edit'].includes(kind)) throw new Stop('BLOCKED', `unknown --kind ${kind}`);
  const needsProof = kind === 'bug' || kind === 'feature';
  const checks = [...options.check];
  if (!needsProof && kind !== 'edit' && !checks.length && !options.repro.length) {
    throw new Stop('BLOCKED', `a ${kind} needs at least one --check, otherwise nothing proves it is safe`);
  }

  const firstTier = options.tier ?? (kind === 'edit' ? 'small' : 'standard');
  if (!routing.tiers[firstTier]) throw new Stop('BLOCKED', `unknown --tier ${firstTier}`);
  const tiers = [];
  for (let tier = firstTier; tier && tiers.length < routing.maxTiers; tier = routing.tiers[tier].next) tiers.push(tier);

  let task = readText(options.task);
  if (options.fix) {
    // Carries on from an accepted run that turned out to be wrong: the worker
    // gets the first task and change, and the first proof must keep passing.
    const earlier = join(root, '.goat', 'runs', options.fix);
    if (!existsSync(join(earlier, 'verdict.json'))) throw new Stop('BLOCKED', `no run ${options.fix} in ${join(root, '.goat', 'runs')}`);
    const verdict = JSON.parse(readFileSync(join(earlier, 'verdict.json'), 'utf8'));
    if (verdict.verdict !== 'PASS') throw new Stop('BLOCKED', `run ${options.fix} was ${verdict.verdict}, so it changed nothing; run the task again instead`);
    const firstPatch = verdict.patch && existsSync(verdict.patch) ? readFileSync(verdict.patch, 'utf8').slice(0, 20_000) : '';
    task = [
      'A first change for the task below was accepted, but it is wrong. Correct it.',
      `\n## What is wrong\n${task.trim()}`,
      `\n## The first task\n${readFileSync(join(earlier, 'task.md'), 'utf8').trim()}`,
      firstPatch && `\n## The first change (already in the code)\n${firstPatch}`,
    ].filter(Boolean).join('\n');
    for (const command of verdict.repro_commands ?? []) if (!checks.includes(command)) checks.push(command);
  }
  const design = options.design ? readText(options.design) : '';
  const allow = new Set(options.allow);
  if (design) allow.add('structural');
  const taste = preferences(root);

  const id = newId();
  ignoreLocally(root);
  const evidence = join(root, '.goat', 'runs', id);
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, 'task.md'), task);
  let files = 0;
  const save = (name, text) => {
    const path = join(evidence, `${String(++files).padStart(2, '0')}-${name}`);
    writeFileSync(path, text);
    return path;
  };

  const job = { tiers, attempts: [], tokens: { input: 0, output: 0 }, ws: null };
  const finish = (result) => {
    const full = { run: id, ...result, attempts: job.attempts, worker_tokens: job.tokens, evidence };
    writeFileSync(join(evidence, 'verdict.json'), JSON.stringify(full, null, 2));
    return full;
  };

  let lastTree = null;
  try {
    const ws = openWorkspace(root, prefix, id, { inPlace: options['in-place'], extraLinks: options.link });
    job.ws = ws;
    job.call = (call) => {
      const promptFile = join(evidence, `${String(++files).padStart(2, '0')}-prompt.md`);
      const result = worker({ dir: ws.dir, promptFile, ...call });
      job.tokens.input += result.usage?.inputTokens ?? 0;
      job.tokens.output += result.usage?.outputTokens ?? 0;
      save('reply.md', result.message ?? result.error ?? '');
      return result;
    };
    const execute = (command, label) => {
      const result = shell(command, ws.dir);
      save(`${label}.log`, `$ ${command}\nexit ${result.code}\n\n${result.output}`);
      return result;
    };

    // Step 1: see the problem fail before anything is changed.
    let base = ws.startTree;
    let repro = options.repro;
    let locked = [];
    const expected = options.expect ? new RegExp(options.expect, 'i') : null;
    const redProblem = (result) => {
      if (result.broken) return `The command could not run: ${result.command}\n${tail(result.output, 20)}`;
      if (result.ok) return `It passes on the unchanged code, so it does not reproduce the problem: ${result.command}`;
      if (expected && !expected.test(result.output)) {
        return `It fails, but without the expected "${options.expect}": ${result.command}\n${tail(result.output, 20)}`;
      }
      return null;
    };

    if (needsProof && !repro.length) {
      const reproduced = drive(job, {
        stage: 'reproduce',
        base,
        first: (history) => prompts.reproduce({ task, taste, expect: options.expect, history, mayEditTests: allow.has('test-edits') }),
        evaluate: ({ result }) => {
          const tree = ws.snapshot();
          const change = changeBetween(root, base, tree);
          // When the wanted behaviour itself changes, an existing assertion has to change.
          const problems = judge(change, { allow: new Set(allow.has('test-edits') ? ['test-edits'] : []) }).problems;
          if (!change.files.length) problems.push('No test file was written.');
          for (const { path } of change.files) {
            if (!matches(path, TEST_GLOBS)) problems.push(`${path}: only test files may change in this step. Undo it.`);
          }
          const command = [...(result.message ?? '').matchAll(/^\W*REPRO:\s*`?(.+?)`?\s*$/gm)].at(-1)?.[1];
          if (!command) problems.push('Your reply had no "REPRO: <command>" line.');
          else if (!safeRepro(command)) problems.push(`REPRO must be one plain test-runner command, not: ${command}`);
          if (!problems.length) {
            const problem = redProblem(execute(command, 'red'));
            if (problem) problems.push(problem);
            ws.reset(tree);
          }
          return problems.length ? { problems } : { done: { tree, command, files: change.files.map((f) => f.path) } };
        },
      });
      base = reproduced.tree;
      repro = [reproduced.command];
      locked = reproduced.files;
    } else {
      for (const command of repro) {
        const problem = redProblem(execute(command, 'red'));
        if (problem) throw new Stop('BLOCKED', problem);
      }
    }

    const passedBefore = new Map();
    for (const command of checks) {
      const result = execute(command, 'check-before');
      if (result.broken) throw new Stop('BLOCKED', `the check could not run: ${command}\n${tail(result.output, 20)}`);
      passedBefore.set(command, result.ok);
      // With a repro, a failing suite may contain the repro itself.
      if (!result.ok && !repro.length) {
        throw new Stop('BLOCKED', `this check already fails before any change: ${command}\n${tail(result.output, 20)}`);
      }
    }
    ws.reset(base);

    // Step 2: change the code until the script is satisfied.
    const headBefore = tryGit(root, ['rev-parse', '-q', '--verify', 'HEAD']);
    const done = drive(job, {
      stage: 'implement',
      base,
      first: (history) => prompts.implement({
        task, design, taste, repro, checks, scope: options.scope,
        structuralAllowed: allow.has('structural'), history,
      }),
      evaluate: ({ tier, attemptsLeft }) => {
        const tree = ws.snapshot();
        lastTree = tree;
        const change = changeBetween(root, base, tree);
        if (!change.files.length) return { problems: ['You changed no files.'] };
        const { problems, structural } = judge(change, { allow, scope: options.scope, locked });
        if (structural.length) {
          throw new Stop('BLOCKED', `needs an architect decision: ${structural.join('; ')}. Run "goat options", choose one, and pass it with --design.`);
        }
        if (kind === 'edit') {
          const lines = change.added.length + change.removed.length;
          const { files: maxFiles, lines: maxLines } = routing.editLimits;
          if (change.files.length > maxFiles || lines > maxLines) {
            throw new Stop('BLOCKED', `too big for --kind edit (${change.files.length} files, ${lines} lines; the limit is ${maxFiles} and ${maxLines}). Run it as a bug, feature or refactor.`);
          }
        }
        if (ws.inPlace && tryGit(root, ['rev-parse', '-q', '--verify', 'HEAD']) !== headBefore) {
          throw new Stop('BLOCKED', 'the worker moved git HEAD; inspect the repository before going on');
        }
        if (!problems.length) {
          for (const command of repro) {
            const result = execute(command, 'green');
            if (!result.ok) problems.push(`The repro still fails: ${command}\n${tail(result.output)}`);
          }
          for (const command of checks) {
            const result = execute(command, 'check-after');
            if (!result.ok) {
              const note = passedBefore.get(command) ? '' : ' (it also failed before the change)';
              problems.push(`Check failed${note}: ${command}\n${tail(result.output)}`);
            }
          }
          ws.reset(tree);
        }
        if (problems.length) return { problems };
        if (options['no-review'] || kind === 'edit') return { done: { tree, review: 'skipped' } };

        const reviewer = routing.tiers[tier].reviewer;
        log(`review: ${reviewer}`);
        const full = changeBetween(root, ws.startTree, tree).patch;
        const patch = full.length > 60_000 ? `${full.slice(0, 60_000)}\n[diff cut short: read the files]` : full;
        // In the throwaway copy the reviewer may run code to prove a finding.
        // Whatever it changes there is discarded. In place, it may only read.
        const result = job.call({
          model: reviewer,
          readOnly: ws.inPlace,
          timeoutMinutes: routing.reviewTimeoutMinutes,
          prompt: prompts.review({ task, design, patch, canRun: !ws.inPlace }),
        });
        ws.reset(tree);
        const decision = [...(result.message ?? '').matchAll(/VERDICT:\s*(APPROVE|REJECT|DESIGN)/g)].at(-1)?.[1] ?? 'unavailable';
        job.attempts.push({ stage: 'review', model: reviewer, status: decision });
        if (decision === 'DESIGN') {
          throw new Stop('BLOCKED', 'needs an architect decision, raised by the reviewer. Decide, then pass it with --design.', { findings: tail(result.message, 30) });
        }
        if (decision === 'REJECT') {
          const findings = tail(result.message, 30);
          // A stronger writer, with another reviewer, gets a turn before Claude does.
          if (attemptsLeft || tier !== job.tiers.at(-1)) return { problems: [`A reviewer rejected the change:\n${findings}`] };
          throw new Stop('FAIL', 'all commands pass but reviewers still reject the change; read the findings and the patch', { findings });
        }
        return { done: { tree, review: decision } };
      },
    });

    const change = changeBetween(root, ws.startTree, done.tree);
    const patch = save('change.patch', change.patch);
    const sensitive = change.files.map((f) => f.path).filter((path) => matches(path, routing.sensitive, { ignoreCase: true }));
    let applied = ws.inPlace;
    if (!ws.inPlace && !options['no-apply']) {
      const conflicts = applyBack(root, ws, done.tree);
      if (conflicts.length) {
        throw new Stop('BLOCKED', `the change passed, but these files changed in your folder while it ran: ${conflicts.join(', ')}. Nothing was applied.`, { patch });
      }
      applied = true;
    }
    let claudeReview = 'not required';
    if (sensitive.length) claudeReview = `required: touches sensitive files ${sensitive.join(', ')}`;
    else if (done.review !== 'APPROVE') claudeReview = `required: the second-model review was ${done.review}`;
    return finish({
      verdict: 'PASS',
      proof: repro.length
        ? `failed before and passes after: ${repro.join(' ; ')}`
        : checks.length ? 'checks passed before and after (shows nothing broke, not that the task is done)'
          : 'none: a small edit, checked for shortcuts and size only',
      repro_commands: repro,
      checks_passed: checks,
      review: done.review,
      claude_review: claudeReview,
      // Saves Claude a file read when it has to look at a small change.
      ...(claudeReview !== 'not required' && change.patch.length <= routing.inlinePatchChars ? { patch_text: change.patch } : {}),
      files: change.files.map((f) => `${f.status} ${f.path}`),
      applied,
      patch,
    });
  } catch (error) {
    const stop = error instanceof Stop ? error : new Stop('BLOCKED', `goat itself failed: ${error.stack ?? error.message}`);
    const extra = { ...stop.extra };
    if (!extra.patch && lastTree) {
      try {
        extra.patch = save('rejected.patch', changeBetween(root, job.ws.startTree, lastTree).patch);
      } catch (patchError) {
        log(patchError.message);
      }
    }
    return finish({ verdict: stop.verdict, reason: stop.message, applied: Boolean(job.ws?.inPlace && lastTree), ...extra });
  } finally {
    job.ws?.close();
  }
}

function explore(mode, options) {
  const dir = resolve(options.dir);
  const root = tryGit(dir, ['rev-parse', '--show-toplevel']);
  const question = mode === 'options' ? readText(options.task ?? '') : options.question;
  if (!question) throw new Stop('BLOCKED', mode === 'options' ? 'no --task given' : 'no --question given');

  let record = '';
  if (mode === 'why' && root) {
    const paths = options.path.length ? ['--', ...options.path] : [];
    record = [
      tryGit(dir, ['log', '-n', '40', '--date=short', '--format=%h %ad %an: %s', ...paths]) ?? '',
      (tryGit(dir, ['log', '-n', '8', '-p', '--date=short', ...paths]) ?? '').slice(0, 30_000),
    ].join('\n\n').trim();
  }
  const prompt = mode === 'how' ? prompts.how(question)
    : mode === 'why' ? prompts.why(question, record)
      : prompts.options(question);

  const notes = join(root ?? dir, '.goat', 'notes');
  if (root) ignoreLocally(root);
  mkdirSync(notes, { recursive: true });
  const id = newId();
  const model = mode === 'options' ? routing.architect : routing.explorer;
  log(`${mode}: ${model}`);
  const result = worker({ dir, model, prompt, readOnly: true, promptFile: join(notes, `${mode}-${id}.prompt.md`) });
  if (result.status !== 'completed') throw new Stop('BLOCKED', result.error ?? result.status);
  const answer = join(notes, `${mode}-${id}.md`);
  writeFileSync(answer, result.message ?? '');
  process.stdout.write(`${(result.message ?? '').slice(0, 12_000)}\n\n(saved to ${answer}; written by ${model}, not verified)\n`);
}

function doctor() {
  const version = runProcess({ command: `${WORKER_COMMAND()} --version`, cwd: process.cwd(), timeoutMs: 60_000 });
  const listing = runProcess({ command: `${WORKER_COMMAND()} --list-models`, cwd: process.cwd(), timeoutMs: 60_000 });
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
  const used = new Set([routing.explorer, routing.architect]);
  for (const tier of Object.values(routing.tiers)) used.add(tier.writer).add(tier.reviewer);
  const known = new Set(listing.stdout.split('\n').map((line) => line.trim().split(/\s+/)[0]));
  const missing = [...used].filter((model) => !known.has(model));
  console.log(`git: ${git.status === 0 ? git.stdout.trim() : 'NOT FOUND'}`);
  console.log(`command code: ${version.code === 0 ? version.stdout.trim().split('\n')[0] : 'NOT FOUND (install it and run "command-code login")'}`);
  console.log(`models listed: ${listing.code === 0 ? 'yes' : 'NO (is Command Code logged in?)'}`);
  for (const model of used) console.log(`  ${missing.includes(model) ? 'MISSING' : 'ok     '} ${model}`);
  if (git.status !== 0 || version.code !== 0 || missing.length) process.exitCode = 1;
}

function main(argv) {
  const [command, ...rest] = argv;
  const string = { type: 'string' };
  const list = { type: 'string', multiple: true, default: [] };
  const flag = { type: 'boolean', default: false };
  let options;
  try {
    options = parseArgs({
      args: rest,
      options: {
        dir: { type: 'string', default: '.' }, task: string, tier: string, kind: string, expect: string,
        design: string, question: string, fix: string, repro: list, check: list, scope: list, allow: list, link: list,
        path: list, 'in-place': flag, 'no-apply': flag, 'no-review': flag,
      },
    }).values;
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exitCode = 64;
    return;
  }

  try {
    if (command === 'run') {
      const result = run(options);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = { PASS: 0, FAIL: 1, BLOCKED: 2 }[result.verdict];
    } else if (['how', 'why', 'options'].includes(command)) explore(command, options);
    else if (command === 'doctor') doctor();
    else {
      console.error(USAGE);
      process.exitCode = 64;
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    console.log(JSON.stringify({ verdict: error.verdict, reason: error.message }, null, 2));
    process.exitCode = { FAIL: 1, BLOCKED: 2 }[error.verdict];
  }
}

main(process.argv.slice(2));
