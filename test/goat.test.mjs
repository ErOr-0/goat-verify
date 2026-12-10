import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findSlop, judge, matches, TEST_GLOBS } from '../skills/goat/gates.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const goatScript = join(here, '..', 'skills', 'goat', 'goat.mjs');
const fakeWorker = `"${process.execPath}" "${join(here, 'fake-worker.mjs')}"`;
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })));

const BUGGY = 'module.exports = (a, b) => a - b;\n';
const FIXED = 'module.exports = (a, b) => a + b;\n';
const TEST = "const assert = require('node:assert');\nassert.strictEqual(require('../add.js')(2, 3), 5);\n";
const REPRO = ['--repro', 'node test/add.test.js'];

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function git(cwd, ...args) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

function repository(files = { 'add.js': BUGGY, 'test/add.test.js': TEST }) {
  const root = mkdtempSync(join(tmpdir(), 'goat-test-'));
  made.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@localhost');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'core.autocrlf', 'true');
  write(root, files);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'start');
  return root;
}

const goat = (root, scenario, args, extraEnv = {}) => goatTask(root, scenario, args, 'add(2, 3) must return 5', extraEnv);

function goatTask(root, scenario, args, task, extraEnv = {}) {
  const box = mkdtempSync(join(tmpdir(), 'goat-fake-'));
  made.push(box);
  const file = join(box, 'scenario.json');
  writeFileSync(file, JSON.stringify(scenario));
  const run = spawnSync(process.execPath, [goatScript, 'run', '--dir', root, '--task', task, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GOAT_WORKER_CMD: fakeWorker, GOAT_FAKE: file, ...extraEnv },
  });
  assert.ok(run.stdout.trim().startsWith('{'), `no verdict:\n${run.stdout}\n${run.stderr}`);
  const calls = existsSync(`${file}.calls`)
    ? readFileSync(`${file}.calls`, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [];
  return { result: JSON.parse(run.stdout), code: run.status, calls, file };
}

const source = (root) => readFileSync(join(root, 'add.js'), 'utf8').replace(/\r\n/g, '\n');

describe('verdicts', () => {
  it('passes a real fix and copies it into the folder', () => {
    const root = repository();
    const { result, code } = goat(root, { writes: [{ edit: { 'add.js': FIXED } }] }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(code, 0);
    assert.equal(source(root), FIXED);
    assert.equal(result.review, 'APPROVE');
    assert.equal(result.claude_review, 'not required');
    assert.deepEqual(result.files, ['M add.js']);
    assert.equal(git(root, 'status', '--porcelain').trim(), 'M add.js');
    assert.equal(git(root, 'worktree', 'list').trim().split('\n').length, 1);
  });

  it('is BLOCKED when the repro does not fail first, without calling a model', () => {
    const root = repository({ 'add.js': FIXED, 'test/add.test.js': TEST });
    const { result, code, calls } = goat(root, { writes: [{}] }, REPRO);
    assert.equal(result.verdict, 'BLOCKED');
    assert.equal(code, 2);
    assert.match(result.reason, /does not reproduce/);
    assert.equal(calls.length, 0);
  });

  it('is BLOCKED when the failure is not the expected one', () => {
    const { result } = goat(repository(), { writes: [{}] }, [...REPRO, '--expect', 'database timeout']);
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(result.reason, /without the expected/);
  });

  it('does not believe a worker that only claims success', () => {
    const root = repository();
    const { result, code, calls } = goat(root, { writes: [{ message: 'Fixed and all tests pass!' }] }, REPRO);
    assert.equal(result.verdict, 'FAIL');
    assert.equal(code, 1);
    assert.equal(source(root), BUGGY);
    assert.equal(calls.length, 6, 'two attempts on each of three tiers');
  });

  it('rejects a worker that edits the test instead of the code', () => {
    const root = repository();
    const cheat = { edit: { 'test/add.test.js': "require('node:assert');\n" } };
    const { result } = goat(root, { writes: [cheat] }, REPRO);
    assert.equal(result.verdict, 'FAIL');
    assert.match(JSON.stringify(result.attempts), /Fix the code, not the test/);
    assert.equal(readFileSync(join(root, 'test/add.test.js'), 'utf8').replace(/\r\n/g, '\n'), TEST);
  });

  it('sends sloppy code back and passes only the clean version', () => {
    const root = repository();
    const sloppy = 'module.exports = (a, b) => {\n  // TODO handle strings\n  try { return a + b; } catch (e) {}\n};\n';
    const { result, calls } = goat(root, { writes: [{ edit: { 'add.js': sloppy } }, { edit: { 'add.js': FIXED } }] }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.match(calls[1].prompt, /unfinished code/);
    assert.match(calls[1].prompt, /an error is swallowed/);
    assert.equal(calls[1].session, 'session-0');
    assert.equal(source(root), FIXED);
  });

  it('starts the next tier from clean code with a stronger model', () => {
    const root = repository();
    const junk = { edit: { 'junk.js': 'module.exports = 1;\n' } };
    const { result, calls } = goat(root, { writes: [junk, junk, { edit: { 'add.js': FIXED } }] }, [...REPRO, '--tier', 'small']);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(calls[0].model, 'deepseek/deepseek-v4.1-flash');
    assert.equal(calls[2].model, 'z-ai/glm-5.3-flash');
    assert.equal(calls[2].session, null);
    assert.ok(!existsSync(join(root, 'junk.js')), 'rejected work must not reach the folder');
  });

  it('moves up a tier when a model cannot be run', () => {
    const { result } = goat(repository(), {
      writes: [{ status: 'failed', error: 'model is gone' }, { edit: { 'add.js': FIXED } }],
    }, [...REPRO, '--tier', 'small']);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(result.attempts[1].tier, 'standard');
  });

  it('is BLOCKED when the worker says it is blocked', () => {
    const { result } = goat(repository(), { writes: [{ message: 'BLOCKED: the spec does not say how to round' }] }, REPRO);
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(result.reason, /how to round/);
  });

  it('stops for an architect decision on a new dependency', () => {
    const root = repository({ 'add.js': BUGGY, 'test/add.test.js': TEST, 'package.json': '{"name":"x"}\n' });
    const edit = { 'add.js': FIXED, 'package.json': '{"name":"x","dependencies":{"left-pad":"1.0.0"}}\n' };
    const { result } = goat(root, { writes: [{ edit }] }, REPRO);
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(result.reason, /architect decision/);
    assert.equal(source(root), BUGGY);
  });

  it('gives the findings of the reviewer back to the writer', () => {
    const { result, calls } = goat(repository(), {
      writes: [{ edit: { 'add.js': 'module.exports = () => 5;\n' } }, { edit: { 'add.js': FIXED } }],
      reviews: [{ message: 'add.js:1 returns 5 for add(1, 1)\nVERDICT: REJECT' }, { message: 'VERDICT: APPROVE' }],
    }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.match(calls[2].prompt, /returns 5 for add\(1, 1\)/);
    assert.notEqual(calls[1].model, calls[0].model, 'the reviewer is a different model');
  });

  it('fails, and applies nothing, when the reviewer keeps rejecting', () => {
    const root = repository();
    const { result } = goat(root, {
      writes: [{ edit: { 'add.js': 'module.exports = () => 5;\n' } }, { edit: { 'add.js': 'module.exports = (a) => a + 3;\n' } }],
      reviews: [{ message: 'hardcoded\nVERDICT: REJECT' }],
    }, REPRO);
    assert.equal(result.verdict, 'FAIL');
    assert.match(result.findings, /hardcoded/);
    assert.ok(existsSync(result.patch));
    assert.equal(source(root), BUGGY);
  });

  it('tries a stronger model, with the findings, before giving up on a rejection', () => {
    const wrong = { edit: { 'add.js': 'module.exports = () => 5;\n' } };
    const reject = { message: 'add.js:1 returns 5 for add(1, 1)\nVERDICT: REJECT' };
    const { result, calls } = goat(repository(), {
      writes: [wrong, wrong, { edit: { 'add.js': FIXED } }],
      reviews: [reject, reject, { message: 'VERDICT: APPROVE' }],
    }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    const stronger = calls[4];
    assert.equal(stronger.model, 'xiaomi/mimo-v2.6-pro');
    assert.match(stronger.prompt, /returns 5 for add\(1, 1\)/);
    assert.equal(calls[5].model, 'zai-org/glm-5.3', 'a second opinion comes from another reviewer');
  });

  it('hands a design question from the reviewer to Claude instead of guessing', () => {
    const root = repository();
    const { result, calls } = goat(root, {
      writes: [{ edit: { 'add.js': FIXED } }],
      reviews: [{ message: 'Are amounts cents or decimals?\nVERDICT: DESIGN' }],
    }, REPRO);
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(result.reason, /architect decision/);
    assert.match(result.findings, /cents or decimals/);
    assert.equal(calls.length, 2);
    assert.equal(source(root), BUGGY);
  });

  it('asks for a Claude review when the reviewer gives no verdict', () => {
    const { result } = goat(repository(), { writes: [{ edit: { 'add.js': FIXED } }], reviews: [{ message: 'looks fine' }] }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.match(result.claude_review, /required/);
  });

  it('makes the worker write the repro before the fix', () => {
    const root = repository({ 'add.js': BUGGY });
    const { result, calls } = goat(root, {
      writes: [
        { edit: { 'test/new.test.js': TEST }, message: 'wrote it\nREPRO: node test/new.test.js' },
        { edit: { 'add.js': FIXED } },
      ],
    }, []);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.match(calls[0].prompt, /REPRODUCE/);
    assert.match(result.proof, /node test\/new\.test\.js/);
    assert.deepEqual(result.files.sort(), ['A test/new.test.js', 'M add.js']);
    assert.ok(existsSync(join(root, 'test/new.test.js')));
  });

  it('rejects a repro that passes on the broken code, and fake repro commands', () => {
    const weak = { edit: { 'test/new.test.js': "require('../add.js');\n" }, message: 'REPRO: node test/new.test.js' };
    const fake = { edit: { 'test/new.test.js': TEST }, message: 'REPRO: node -e "process.exit(1)"' };
    const { result } = goat(repository({ 'add.js': BUGGY }), { writes: [weak, fake, weak] }, []);
    assert.equal(result.verdict, 'FAIL');
    assert.match(JSON.stringify(result.attempts), /does not reproduce/);
    assert.match(JSON.stringify(result.attempts), /plain test-runner command/);
  });

  it('is BLOCKED for a refactor with nothing to check it', () => {
    const { result } = goat(repository(), { writes: [{}] }, ['--kind', 'refactor']);
    assert.equal(result.verdict, 'BLOCKED');
  });
});

describe('safety of the folder', () => {
  it('keeps uncommitted work and uses it as the starting point', () => {
    const root = repository();
    write(root, { 'mine.txt': 'not committed yet\n' });
    const { result } = goat(root, { writes: [{ edit: { 'add.js': FIXED } }] }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(readFileSync(join(root, 'mine.txt'), 'utf8'), 'not committed yet\n');
    assert.deepEqual(result.files, ['M add.js']);
  });

  it('applies nothing when the same file changed during the job', () => {
    const root = repository();
    const mine = 'module.exports = (a, b) => a * b;\n';
    const { result } = goat(root, { writes: [{ edit: { 'add.js': FIXED, [join(root, 'add.js')]: mine } }] }, REPRO);
    assert.equal(result.verdict, 'BLOCKED', result.reason);
    assert.match(result.reason, /Nothing was applied/);
    assert.equal(source(root), mine);
  });

  it('lets the reviewer run probes but discards what it changes', () => {
    const root = repository();
    const { result, calls } = goat(root, {
      writes: [{ edit: { 'add.js': FIXED } }],
      reviews: [{ edit: { 'probe.js': 'x\n', 'add.js': BUGGY }, message: 'VERDICT: APPROVE' }],
    }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(calls[1].readOnly, false);
    assert.equal(source(root), FIXED);
    assert.ok(!existsSync(join(root, 'probe.js')));
  });

  it('keeps the reviewer read-only when working in place', () => {
    const { result, calls } = goat(repository(), { writes: [{ edit: { 'add.js': FIXED } }] }, [...REPRO, '--in-place']);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(calls[1].readOnly, true);
  });

  it('links node_modules for the tests and never deletes it', () => {
    const root = repository({
      'add.js': BUGGY,
      '.gitignore': 'node_modules/\n',
      'test/add.test.js': "require('dep');\n" + TEST,
    });
    write(root, { 'node_modules/dep/index.js': 'module.exports = 1;\n' });
    const junk = { edit: { 'junk.js': 'module.exports = 1;\n' } };
    const { result } = goat(root, { writes: [junk, junk, { edit: { 'add.js': FIXED } }] }, [...REPRO, '--expect', 'AssertionError']);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(readFileSync(join(root, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n');
  });

  it('works from a sub-folder of the repository', () => {
    const root = repository({ 'web/add.js': BUGGY, 'web/test/add.test.js': TEST });
    const { result } = goat(join(root, 'web'), { writes: [{ edit: { 'add.js': FIXED } }] }, REPRO);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.deepEqual(result.files, ['M web/add.js']);
  });
});

describe('small edits', () => {
  const EDIT = ['--kind', 'edit'];

  it('needs one model call: no repro and no second-model review', () => {
    const root = repository();
    const { result, calls } = goat(root, { writes: [{ edit: { 'add.js': FIXED } }] }, EDIT);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'deepseek/deepseek-v4.1-flash');
    assert.match(result.claude_review, /required/);
    assert.match(result.proof, /small edit/);
    assert.equal(source(root), FIXED);
  });

  it('still rejects shortcuts', () => {
    const sloppy = { edit: { 'add.js': '// TODO later\n' + FIXED } };
    const { result, calls } = goat(repository(), { writes: [sloppy, { edit: { 'add.js': FIXED } }] }, EDIT);
    assert.equal(result.verdict, 'PASS', result.reason);
    assert.match(calls[1].prompt, /unfinished code/);
  });

  it('is BLOCKED when the change is not small', () => {
    const root = repository();
    const big = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n' + FIXED;
    const { result } = goat(root, { writes: [{ edit: { 'add.js': big } }] }, EDIT);
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(result.reason, /too big/);
    assert.equal(source(root), BUGGY);
  });
});

describe('changed behaviour', () => {
  const NEW_TEST = TEST.replace('5)', '6)');
  const step = { edit: { 'test/add.test.js': NEW_TEST }, message: 'REPRO: node test/add.test.js' };
  const fix = { edit: { 'add.js': 'module.exports = (a, b) => a + b + 1;\n' } };

  it('lets the repro update an existing assertion only with --allow test-edits', () => {
    const start = { 'add.js': FIXED, 'test/add.test.js': TEST };
    const refused = goat(repository(start), { writes: [step] }, []);
    assert.equal(refused.result.verdict, 'FAIL');
    const allowed = goat(repository(start), { writes: [step, fix] }, ['--allow', 'test-edits']);
    assert.equal(allowed.result.verdict, 'PASS', allowed.result.reason);
    assert.match(allowed.calls[0].prompt, /update that assertion/);
  });
});

describe('correcting an accepted run', () => {
  it('gives the worker the first task and change, and keeps the first proof passing', () => {
    const root = repository();
    const first = goat(root, { writes: [{ edit: { 'add.js': 'module.exports = (a, b) => (a === 2 ? 5 : a + b);\n' } }], reviews: [{ message: 'unsure' }] }, REPRO);
    assert.equal(first.result.verdict, 'PASS', first.result.reason);
    assert.match(first.result.patch_text, /a === 2/, 'a small patch comes with the verdict when Claude must read it');
    write(root, { 'test/one.test.js': "const assert = require('node:assert');\nassert.strictEqual(require('../add.js')(2, 2), 4);\n" });
    const args = ['--fix', first.result.run, '--repro', 'node test/one.test.js'];
    const second = goatTask(root, { writes: [{ edit: { 'add.js': FIXED } }] }, args, 'add(2, 2) returns 5');
    assert.equal(second.result.verdict, 'PASS', second.result.reason);
    assert.match(second.calls[0].prompt, /accepted, but it is wrong/);
    assert.match(second.calls[0].prompt, /a === 2/);
    assert.deepEqual(second.result.checks_passed, ['node test/add.test.js']);
    assert.equal(second.result.patch_text, undefined, 'no patch text when nobody has to read it');
  });

  it('is BLOCKED for an unknown run', () => {
    const { result } = goat(repository(), { writes: [{}] }, ['--fix', 'nope', ...REPRO]);
    assert.equal(result.verdict, 'BLOCKED');
  });
});

describe('time limits', () => {
  it('kills a worker that hangs, and reports BLOCKED', () => {
    const box = mkdtempSync(join(tmpdir(), 'goat-route-'));
    made.push(box);
    const routing = JSON.parse(readFileSync(join(here, '..', 'skills', 'goat', 'routing.json'), 'utf8'));
    routing.workerTimeoutMinutes = 0.04;
    writeFileSync(join(box, 'routing.json'), JSON.stringify(routing));
    const { result, file } = goat(repository(), { writes: [{ hang: true }] }, [...REPRO, '--tier', 'hard'], {
      GOAT_ROUTING: join(box, 'routing.json'),
    });
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(JSON.stringify(result.attempts), /did not finish/);
    const pid = Number(readFileSync(`${file}.pid`, 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'the hung worker must not keep running');
  });
});

describe('read-only questions', () => {
  const ask = (step) => {
    const root = repository();
    const box = mkdtempSync(join(tmpdir(), 'goat-fake-'));
    made.push(box);
    const file = join(box, 'scenario.json');
    writeFileSync(file, JSON.stringify({ writes: [step] }));
    return spawnSync(process.execPath, [goatScript, 'how', '--dir', root, '--question', 'what is add?'], {
      encoding: 'utf8',
      env: { ...process.env, GOAT_WORKER_CMD: fakeWorker, GOAT_FAKE: file },
    });
  };

  it('prints the answer and the model that wrote it', () => {
    const run = ask({ message: 'add is a function' });
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /add is a function/);
    assert.match(run.stdout, /not verified/);
  });

  it('is BLOCKED when there is no answer', () => {
    const run = ask({ status: 'failed', message: '', error: 'no credits' });
    assert.equal(run.status, 2);
    assert.match(run.stdout, /no credits/);
  });
});

describe('gates', () => {
  const lines = (file, ...texts) => texts.map((text, index) => ({ file, line: index + 1, text }));

  it('finds the usual shortcuts', () => {
    const cases = {
      'skipped-test': ['a.test.js', "it.skip('x', () => {})"],
      suppression: ['a.ts', '// @ts-ignore'],
      'swallowed-error': ['a.cs', 'catch (Exception) { }'],
      placeholder: ['a.cs', 'throw new NotImplementedException();'],
      'fake-assert': ['ATests.cs', 'Assert.True(true);'],
      'type-escape': ['a.ts', 'const x = y as any;'],
      'debug-leftover': ['a.js', 'console.log(user)'],
      'own-mock': ['a.test.ts', "vi.mock('../invoice')"],
      'narration-comment': ['a.js', '// Fixed: now adds correctly'],
    };
    for (const [rule, [file, text]] of Object.entries(cases)) {
      assert.deepEqual(findSlop(lines(file, text)).map((hit) => hit.rule), [rule], rule);
    }
    assert.equal(findSlop(lines('a.py', 'except Exception:', '    pass')).length, 1);
  });

  it('leaves ordinary code and documents alone', () => {
    const fine = lines('a.ts',
      '<input placeholder="Name" />',
      'model.fit(data);',
      'try { run(); } catch (error) { report(error); }',
      '// Retries are capped because the gateway rate-limits.',
      'const company: Company = anyCompany;',
    );
    assert.deepEqual(findSlop(fine), []);
    assert.deepEqual(findSlop(lines('README.md', 'TODO: write docs')), []);
  });

  it('can allow one rule', () => {
    assert.deepEqual(findSlop(lines('cli.js', 'console.log(help)'), new Set(['slop:debug-leftover'])), []);
  });

  it('knows test files from look-alikes', () => {
    assert.ok(matches('src/App.Tests/InvoiceTests.cs', TEST_GLOBS));
    assert.ok(!matches('src/Latest.cs', TEST_GLOBS));
    assert.ok(!matches('src/contest.cs', TEST_GLOBS));
  });

  it('flags schema changes and stray files', () => {
    const empty = { removed: [], readBefore: () => '', readAfter: () => '' };
    const schema = judge({ ...empty, files: [{ status: 'M', path: 'db/setup.sql' }], added: lines('db/setup.sql', 'ALTER TABLE Invoice ADD Note nvarchar(50)') });
    assert.equal(schema.structural.length, 1);
    const stray = judge({ ...empty, files: [{ status: 'A', path: 'FIX_SUMMARY.md' }], added: [] });
    assert.match(stray.problems[0], /stray file/);
  });
});
