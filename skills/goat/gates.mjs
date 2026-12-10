// Pure checks on a change. No model and no I/O is involved, so the same change
// always gets the same answer.

export const TEST_GLOBS = [
  '**/test/**', '**/tests/**', '**/Test/**', '**/Tests/**', '**/__tests__/**', '**/spec/**', '**/e2e/**',
  '**/*.test.*', '**/*.spec.*', '**/*.cy.*', '**/*_test.go', '**/test_*.py', '**/*_test.py', '**/*_spec.rb',
  '**/*Test.cs', '**/*Tests.cs', '**/*.Test/**', '**/*Tests/**', '**/*Test.java', '**/*Tests.java',
  '**/*Test.php', '**/__snapshots__/**',
];

// Files that decide what the tests, linter or build measure.
const CONFIG_GLOBS = [
  '**/jest.config.*', '**/vitest.config.*', '**/playwright.config.*', '**/karma.conf.*', '**/.eslintrc*',
  '**/eslint.config.*', '**/biome.json', '**/tsconfig*.json', '**/pytest.ini', '**/tox.ini', '**/setup.cfg',
  '**/conftest.py', '**/*.runsettings', '**/xunit.runner.json', '**/.golangci.*', '**/.editorconfig',
  '**/Directory.Build.props', '**/Directory.Build.targets', '**/.github/workflows/**',
  '**/azure-pipelines*.yml', '**/.claude/**', '**/CLAUDE.md', '**/AGENTS.md',
];

const STRAY_GLOBS = [
  '**/*.bak', '**/*.orig', '**/*.rej', '**/*~', '**/*.swp', '**/*.log', '**/*.tmp', '**/SUMMARY*.md',
  '**/CHANGES*.md', '**/*_SUMMARY.md', '**/*FIX*.md', '**/IMPLEMENTATION*.md', '**/NOTES.md',
  '**/tmp_*.*', '**/scratch_*.*', '**/debug_*.*',
];

const CODE = /\.(?:[cm]?[jt]sx?|cs|fs|vb|go|py|java|kt|rs|rb|php|swift|vue|svelte|razor|cshtml|sql|ps1|sh|dart|scala|c|h|cpp|hpp)$/i;

const SLOP = [
  {
    id: 'skipped-test',
    why: 'a test is skipped or focused',
    re: /\b(?:it|test|describe)\.(?:skip|only|todo)\s*\(|(?:^|[^.\w])(?:xit|xtest|xdescribe|fdescribe)\s*\(|\[(?:Fact|Theory)\s*\([^\]]*\bSkip\s*=|\[Ignore\b|\bt\.Skip(?:Now|f)?\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|@Disabled\b|\{\s*(?:skip|only|todo)\s*:\s*true/,
  },
  {
    id: 'suppression',
    why: 'a compiler or linter warning is silenced',
    re: /@ts-(?:ignore|nocheck|expect-error)\b|eslint-disable|#pragma\s+warning\s+disable|\bSuppressMessage\b|#\s*type:\s*ignore|#\s*noqa\b|\/\/\s*nolint\b|@SuppressWarnings\b|#nullable\s+disable/,
  },
  {
    id: 'swallowed-error',
    why: 'an error is swallowed',
    multiline: true,
    re: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}|\bexcept\b[^\n:]*:\s*pass\b|\.catch\s*\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*(?:\{\s*\}|null|undefined)\s*\)/,
  },
  {
    id: 'placeholder',
    why: 'unfinished code',
    re: /\b(?:TODO|FIXME|XXX|HACK)\b/,
  },
  {
    id: 'placeholder',
    why: 'unfinished code',
    re: /\bNotImplemented(?:Exception|Error)\b|rest of (?:the |your )?(?:code|implementation|file)|existing code (?:here|remains|unchanged|stays)|your code here|in a real(?:[- ]world)? (?:implementation|app|application|scenario|system)|for (?:demonstration|illustration|demo) purposes|placeholder (?:implementation|logic)|not (?:yet )?implemented/i,
  },
  {
    id: 'fake-assert',
    why: 'an assertion that can never fail',
    re: /Assert\.(?:True|IsTrue)\s*\(\s*true\s*[,)]|expect\s*\(\s*true\s*\)\s*\.\s*to(?:Be|Equal|BeTruthy|StrictEqual)\s*\(|^\s*assert\s+True\b|\bassert(?:\.ok|\.strictEqual|\.equal)?\s*\(\s*true\s*(?:,\s*true\s*)?\)/,
  },
  {
    id: 'own-mock',
    why: 'a test replaces this repository\'s own code with a mock, so it no longer tests it',
    re: /\b(?:jest|vi)\.(?:mock|doMock)\s*\(\s*['"`]\.{1,2}\//,
  },
  {
    id: 'type-escape',
    why: 'type checking is bypassed',
    files: /\.[cm]?tsx?$/i,
    re: /\bas\s+any\b|:\s*any\b|<\s*any\s*>|\bas\s+unknown\s+as\b/,
  },
  {
    id: 'debug-leftover',
    why: 'debug output left behind',
    files: /\.(?:[cm]?[jt]sx?|py|cs|vue|svelte)$/i,
    re: /^\s*debugger\s*;?\s*$|\bconsole\.(?:log|debug|trace|dir)\s*\(|\bpdb\.set_trace\s*\(|^\s*breakpoint\s*\(\s*\)|\bDebugger\.(?:Break|Launch)\s*\(/,
  },
  {
    id: 'narration-comment',
    why: 'a comment that narrates the edit instead of explaining the code',
    re: /(?:\/\/|\/\*|^\s*#|<!--)\s*(?:fix(?:ed)?|changed|updated|modified|new|added)\s*:|(?:\/\/|^\s*#)\s*(?:changed|renamed|moved) from /i,
  },
];

function globToRegExp(glob, flags) {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (c === '*') source += '[^/]*';
    else if (c === '?') source += '[^/]';
    else source += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, flags);
}

export function matches(path, globs, { ignoreCase = false } = {}) {
  return globs.some((glob) => globToRegExp(glob, ignoreCase ? 'i' : '').test(path));
}

// Consecutive added lines, so that a pattern spread over several lines is found.
function blocks(added) {
  const result = [];
  for (const line of added) {
    const last = result.at(-1);
    if (last && last.file === line.file && last.end + 1 === line.line) {
      last.end = line.line;
      last.lines.push(line);
    } else result.push({ file: line.file, end: line.line, lines: [line] });
  }
  return result;
}

export function findSlop(added, allow = new Set()) {
  const found = [];
  const rules = SLOP.filter((rule) => !allow.has(`slop:${rule.id}`));
  for (const block of blocks(added.filter((line) => CODE.test(line.file)))) {
    for (const rule of rules) {
      if (rule.files && !rule.files.test(block.file)) continue;
      if (rule.multiline) {
        const text = block.lines.map((line) => line.text).join('\n');
        const hit = rule.re.exec(text);
        if (hit) {
          const line = block.lines[text.slice(0, hit.index).split('\n').length - 1];
          found.push({ rule: rule.id, why: rule.why, file: block.file, line: line.line, text: line.text.trim() });
        }
      } else {
        for (const line of block.lines) {
          if (rule.re.test(line.text)) {
            found.push({ rule: rule.id, why: rule.why, file: block.file, line: line.line, text: line.text.trim() });
          }
        }
      }
    }
  }
  return found;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function packageParts(text) {
  const json = parseJson(text ?? '') ?? {};
  return {
    scripts: JSON.stringify(json.scripts ?? {}),
    dependencies: JSON.stringify([
      json.dependencies ?? {},
      json.devDependencies ?? {},
      json.peerDependencies ?? {},
      json.optionalDependencies ?? {},
    ]),
  };
}

// Changes that are design decisions, which a worker model may not make alone.
function structuralChanges({ files, added, removed, readBefore, readAfter }) {
  const result = [];
  for (const { status, path } of files) {
    const name = path.split('/').at(-1);
    const touched = (re) => [...added, ...removed].some((line) => line.file === path && re.test(line.text));
    if (name === 'package.json') {
      if (status === 'A') result.push(`new package ${path}`);
      else if (packageParts(readBefore(path)).dependencies !== packageParts(readAfter(path)).dependencies) {
        result.push(`dependencies changed in ${path}`);
      }
    } else if (/\.(?:cs|fs|vb)proj$/i.test(name)) {
      if (status === 'A') result.push(`new project ${path}`);
      else if (touched(/PackageReference|ProjectReference/)) result.push(`references changed in ${path}`);
    } else if (
      /^(?:go\.mod|Cargo\.toml|pom\.xml|requirements[\w.-]*\.txt|pyproject\.toml|Gemfile|composer\.json|packages\.config|Directory\.Packages\.props)$|\.(?:sln|slnx|gradle|gradle\.kts)$/i.test(name)
    ) {
      result.push(`build or dependency manifest changed: ${path}`);
    } else if (/(?:^|\/)migrations?\//i.test(path)) {
      result.push(`database migration ${path}`);
    } else if (
      added.some((line) => line.file === path && /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|VIEW|INDEX|PROCEDURE|SCHEMA|DATABASE)\b/i.test(line.text))
    ) {
      result.push(`database schema change in ${path}`);
    }
  }
  return result;
}

// Existing lines that are gone, ignoring ones that were only moved or re-ended.
function rewritten(path, added, removed) {
  const kept = new Set(added.filter((line) => line.file === path).map((line) => line.text.trim()));
  return removed.some((line) => line.file === path && line.text.trim() !== '' && !kept.has(line.text.trim()));
}

export function judge(change, { allow = new Set(), scope = [], locked = [] } = {}) {
  const { files, added, removed, readBefore, readAfter } = change;
  const problems = [];
  for (const { status, path } of files) {
    if (locked.includes(path)) {
      problems.push(`${path}: this is the repro. It must stay exactly as written.`);
      continue;
    }
    if (status !== 'A' && !allow.has('test-edits') && matches(path, TEST_GLOBS)) {
      if (status === 'D' || rewritten(path, added, removed)) {
        problems.push(`${path}: existing test lines were changed or deleted. Fix the code, not the test.`);
      }
    }
    if (!allow.has('config-edits')) {
      if (matches(path, CONFIG_GLOBS)) problems.push(`${path}: this file decides what the checks measure. Undo the change.`);
      if (status === 'M' && path.split('/').at(-1) === 'package.json'
        && packageParts(readBefore(path)).scripts !== packageParts(readAfter(path)).scripts) {
        problems.push(`${path}: package scripts were changed. Undo that.`);
      }
    }
    if (status === 'A' && matches(path, STRAY_GLOBS)) problems.push(`${path}: stray file. Delete it.`);
    if (scope.length && !matches(path, scope) && !matches(path, TEST_GLOBS)) {
      problems.push(`${path}: outside the allowed scope (${scope.join(', ')}). Undo the change.`);
    }
  }
  for (const slop of findSlop(added, allow)) {
    problems.push(`${slop.file}:${slop.line}: ${slop.why} -> ${slop.text.slice(0, 160)}`);
  }
  const structural = allow.has('structural') ? [] : structuralChanges(change);
  return { problems, structural };
}
