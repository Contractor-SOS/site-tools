// Tests for the SEED-05 safety fixes in claude-edit.yml and the pins check:
// node --test .github/scripts/*.test.mjs
// (The Python parts, the SVG check and the signed report, are tested by
// test_edit_scripts.py.)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkText } from './pins-check.mjs';

const WF = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'workflows');
const edit = fs.readFileSync(path.join(WF, 'claude-edit.yml'), 'utf8');
const lines = edit.split('\n');

// A heredoc body exactly as bash writes it: between the line holding startLine
// and the line endLine, less the end line's indent
function block(text, startLine, endLine) {
  const l = text.split('\n');
  const start = l.findIndex((x) => x.trim() === startLine);
  assert.ok(start >= 0, 'no line ' + startLine);
  let end = start + 1;
  while (l[end].trim() !== endLine) end++;
  const indent = l[end].length - l[end].trimStart().length;
  return l.slice(start + 1, end).map((x) => (x.trim() ? x.slice(indent) : '')).join('\n') + '\n';
}

// The steps of the edit job: name, and the text of the step
function steps() {
  const out = [];
  let cur = null;
  for (const line of lines) {
    const m = /^      - name: (.*)$/.exec(line);
    if (m) {
      cur = { name: m[1], text: '' };
      out.push(cur);
    }
    if (cur) cur.text += line + '\n';
  }
  return out;
}

test('pins check: a moving tag, a missing comment and npm install fail; a full commit with its version passes', () => {
  assert.equal(checkText('      - uses: actions/checkout@v6\n').length, 1);
  assert.equal(checkText('        uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n').length, 1);
  assert.equal(checkText('        uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6\n').length, 0);
  assert.equal(checkText('        uses: ./.github/actions/local\n').length, 0);
  assert.equal(checkText('        uses: anthropics/claude-code-action@v1\n').length, 1);
  assert.equal(checkText('          npm install --no-save sharp@0.35.5\n').length, 1);
  assert.equal(checkText('          npx playwright install\n').length, 1);
  assert.equal(checkText('          npm ci --ignore-scripts\n').length, 0);
});

test('pins check: every workflow in this repository passes', () => {
  for (const f of fs.readdirSync(WF).filter((x) => x.endsWith('.yml'))) {
    assert.deepEqual(checkText(fs.readFileSync(path.join(WF, f), 'utf8'), f), [], f);
  }
});

test('fix 1: no Claude GitHub Action, no OIDC token, one run path for both sign-ins', () => {
  assert.ok(!edit.includes('claude-code-action'));
  assert.ok(!/id-token/.test(edit));
  const claudeSteps = steps().filter((s) => s.text.includes('claude-direct/run.sh" '));
  assert.deepEqual(claudeSteps.map((s) => s.name), ['Run Claude', 'Look at the pictures and correct the change', 'Look again and confirm']);
  for (const s of claudeSteps) {
    assert.ok(!/\n        if: .*signin/.test(s.text), s.name + ' must run for both sign-ins');
    assert.match(s.text, /ANTHROPIC_API_KEY: \$\{\{ steps\.setup\.outputs\.signin == 'api_key' && secrets\.ANTHROPIC_API_KEY \|\| '' \}\}/);
    assert.match(s.text, /CLAUDE_CODE_OAUTH_TOKEN: \$\{\{ steps\.setup\.outputs\.signin == 'plan_token' && secrets\.CLAUDE_CODE_OAUTH_TOKEN \|\| '' \}\}/);
  }
  const install = steps().find((s) => s.name === 'Install Claude Code for the direct run');
  assert.ok(!/\n        if:/.test(install.text), 'Claude Code is installed for both sign-ins');
});

test('fix 1: the fence lets Claude write only site/, the summary, the crop list and the look notes', () => {
  const runSh = block(edit, 'cat > "$dir/run.sh" <<\'SH\'', 'SH');
  const allowed = runSh.slice(runSh.indexOf('--allowedTools'), runSh.indexOf('--disallowedTools'));
  const writes = [...allowed.matchAll(/"(Edit|Write)\(([^)]*)\)"/g)].map((m) => m[2]);
  assert.deepEqual([...new Set(writes)].sort(), [
    './site/**', '/$seed/crops.json', '/$seed/look-1/checked.md', '/$seed/look-2/checked.md', '/$seed/summary.md',
  ].sort());
  const denied = runSh.slice(runSh.indexOf('--disallowedTools'), runSh.indexOf('--strict-mcp-config'));
  for (const rule of ['Read(./.git/**)', 'Read(/$seed/originals/**)', 'Read(//proc/**)', 'Grep(./.git/**)', 'Glob(/$seed/originals/**)']) {
    assert.ok(denied.includes('"' + rule + '"'), 'denied: ' + rule);
  }
  assert.match(runSh, /--permission-mode dontAsk/);
  assert.match(runSh, /case "\$\{SIGNIN:-\}" in/);
  // Claude's own words stay out of the log
  assert.ok(!runSh.includes('print("Claude: "'));
});

test('fix 1 tripwire: every step after Claude that runs a script checks the fingerprint first, with the same two lines', () => {
  const all = steps();
  const pinAt = all.findIndex((s) => s.name === 'Fingerprint the scripts before Claude starts');
  assert.ok(pinAt > 0);
  const def = all[pinAt].text.split('\n').find((l) => l.trim().startsWith('scripts_sum() {')).trim();
  for (const s of all.slice(pinAt + 1)) {
    const runsScript = /RUNNER_TEMP\/(seed-images|seed-look|claude-direct|git-before-claude)\/[\w.-]+\.(sh|js)|"\$look\/look\.sh"|safe-git\.sh/.test(s.text);
    if (!runsScript) continue;
    const body = s.text.split('\n').map((l) => l.trim());
    assert.ok(body.includes(def), s.name + ' defines scripts_sum exactly as the pin step does');
    assert.ok(body.some((l) => l.startsWith('[ "$(scripts_sum)" = "${SCRIPTS_SUM:-none}" ] || {')), s.name + ' checks the fingerprint');
    assert.match(s.text, /SCRIPTS_SUM: \$\{\{ steps\.(pin|look1|look_after1|look2|look_after2)\.outputs\.sum/, s.name + ' gets the fingerprint');
    const check = body.findIndex((l) => l.startsWith('[ "$(scripts_sum)"'));
    const firstUse = body.findIndex((l) => /^(bash |\. ")/.test(l) || l.startsWith('bash "$look'));
    assert.ok(check < firstUse || firstUse < 0, s.name + ' checks before it runs a script');
  }
});

test('fix 1 tripwire: a changed or added script changes the fingerprint and stops the step', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripwire-'));
  fs.mkdirSync(path.join(dir, 'seed-images'));
  fs.mkdirSync(path.join(dir, 'git-before-claude'));
  fs.writeFileSync(path.join(dir, 'seed-images', 'checks.sh'), 'echo checks\n');
  fs.writeFileSync(path.join(dir, 'git-before-claude', 'safe-git.sh'), 'echo git\n');
  fs.writeFileSync(path.join(dir, 'seed-images', 'notes.md'), '');
  const pin = steps().find((s) => s.name === 'Fingerprint the scripts before Claude starts').text;
  const def = pin.split('\n').find((l) => l.trim().startsWith('scripts_sum() {')).trim();
  const check = steps().find((s) => s.name === 'Keep changes inside site/').text.split('\n').map((l) => l.trim()).find((l) => l.startsWith('[ "$(scripts_sum)"'));
  const sum = () => spawnSync('bash', ['-c', def + '\nscripts_sum'], { env: { ...process.env, RUNNER_TEMP: dir }, encoding: 'utf8' }).stdout.trim();
  const verify = (expected) => spawnSync('bash', ['-e', '-c', def + '\n' + check + '\necho passed'], { env: { ...process.env, RUNNER_TEMP: dir, SCRIPTS_SUM: expected }, encoding: 'utf8' });
  const before = sum();
  assert.match(before, /^[0-9a-f]{64}$/);
  assert.equal(verify(before).status, 0);
  fs.appendFileSync(path.join(dir, 'seed-images', 'notes.md'), 'a note\n');
  assert.equal(verify(before).status, 0, 'data files may change');
  // SEED-25: run.sh writes each run's usage figures beside its reason; neither is a script
  fs.mkdirSync(path.join(dir, 'claude-direct'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude-direct', 'main.usage.json'), '{"label":"main"}');
  assert.equal(verify(before).status, 0, 'a usage file may be written');
  // ...and run.sh writes a placeholder before Claude starts, so a killed run still counts (PR 6 review should-fix 1)
  const runSh = steps().map((s) => s.text).join('\n');
  assert.match(runSh, /"had_result": false, .*> "\$dir\/\$label\.usage\.json"/);
  fs.rmSync(path.join(dir, 'claude-direct'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'seed-images', 'checks.sh'), 'echo changed\n');
  const r = verify(before);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /tripwire/);
  assert.match(fs.readFileSync(path.join(dir, 'seed-images', 'notes.md'), 'utf8'), /nothing was saved this time/);
  fs.writeFileSync(path.join(dir, 'seed-images', 'checks.sh'), 'echo checks\n');
  assert.equal(verify(before).status, 0);
  fs.writeFileSync(path.join(dir, 'git-before-claude', 'extra.sh'), 'echo new\n');
  assert.equal(verify(before).status, 1, 'an added script stops it too');
  assert.equal(verify('').status, 1, 'no fingerprint stops it');
  fs.rmSync(path.join(dir, 'git-before-claude', 'extra.sh'));
  // Not only scripts: every file a later step trusts (should-fix 2 of the PR 4 review)
  const trusted = [['git-before-claude', 'config'], ['git-before-claude', 'head-commit'], ['git-before-claude', 'head-ref'], ['git-before-claude', 'top'],
    ['seed-images', 'before.json'], ['seed-images', 'downloaded.txt'], ['seed-look', 'site-before-1.tar'], ['seed-lock', 'package-lock.json']];
  for (const [d, n] of trusted) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, d, n), 'as before\n');
  }
  const base = sum();
  assert.equal(verify(base).status, 0);
  for (const [d, n] of trusted) {
    fs.writeFileSync(path.join(dir, d, n), 'changed\n');
    assert.equal(verify(base).status, 1, d + '/' + n + ' changed must stop it');
    fs.writeFileSync(path.join(dir, d, n), 'as before\n');
  }
  // What the steps themselves rewrite, and Claude Code's own output, may change
  fs.mkdirSync(path.join(dir, 'claude-direct', 'home-main'), { recursive: true });
  for (const p of [['seed-images', 'map.json'], ['claude-direct', 'main.jsonl'], ['claude-direct', 'main.err'], ['claude-direct', 'main.reason'], ['claude-direct', 'home-main', 'x.json']]) {
    fs.writeFileSync(path.join(dir, ...p), 'x\n');
  }
  assert.equal(verify(base).status, 0);
});

test('fix 3: a model name that is not a plain model name stops the run in "Check the setup"', { skip: process.platform === 'win32' }, () => {
  const setup = steps().find((s) => s.name === 'Check the setup').text;
  const re = /model_re='([^']+)'/.exec(setup)[1];
  const ok = (m) => spawnSync('bash', ['-c', `model_re='${re}'; [[ "$M" =~ $model_re ]]`], { env: { ...process.env, M: m } }).status === 0;
  for (const m of ['claude-opus-4-1', 'claude-sonnet-4-5-20250929', 'opus', 'claude-opus-4-6[1m]', 'us.anthropic.claude-x:0']) assert.ok(ok(m), m);
  for (const m of ['x --allowedTools Bash', 'opus;id', '$(id)', '-p', 'a\nb', '']) assert.ok(!ok(m), JSON.stringify(m));
  assert.match(setup, /if \[ -n "\$CLAUDE_MODEL" \] && ! \[\[ "\$CLAUDE_MODEL" =~ \$model_re \]\]; then/);
});

test('fix 4: the request, history and file links are never in env, except in the fallback for a run without its own inputs', () => {
  for (const s of steps()) {
    if (s.name === 'Use the request the caller passed') {
      assert.match(s.text, /if: steps\.setup\.outputs\.mode != 'read_change' && github\.event\.inputs\.request == ''/);
      continue;
    }
    for (const name of ['request', 'history', 'screenshots', 'attachments']) {
      assert.ok(!new RegExp(`\\$\\{\\{\\s*inputs\\.${name}\\s*\\}\\}`).test(s.text), `${s.name} puts inputs.${name} in the log`);
    }
  }
  assert.match(edit, /      request:\n        description: Leave out[^\n]*\n        type: string\n        required: false/);
  // No listing of file names
  assert.ok(!/ls -la/.test(edit));
});

test('fix 7: the lockfile is valid, has a checksum for every package and matches look.js', () => {
  const lock = JSON.parse(block(edit, 'cat > "$lock/package-lock.json" <<\'SEEDLOCK\'', 'SEEDLOCK'));
  assert.equal(lock.lockfileVersion, 3);
  const pkgs = Object.entries(lock.packages).filter(([k]) => k);
  assert.ok(pkgs.length > 5);
  for (const [k, v] of pkgs) {
    assert.match(v.integrity, /^sha512-/, k);
    assert.match(v.resolved, /^https:\/\/registry\.npmjs\.org\//, k);
  }
  const lookJs = block(edit, 'cat > "$look/look.js" <<\'LOOKJS\'', 'LOOKJS');
  const pins = JSON.parse(/const PINS = (\[[^\]]*\]);/.exec(lookJs)[1].replace(/'/g, '"'));
  for (const pin of pins) {
    const [name, version] = pin.split(/@(?=[^@]+$)/);
    assert.equal(lock.packages['node_modules/' + name].version, version, pin);
    assert.equal(lock.packages[''].dependencies[name], version, pin);
  }
  assert.equal(lock.packages['node_modules/@img/sharp-linux-x64'].version, lock.packages['node_modules/sharp'].version);
});

test('fix 7: runners are fixed and release-check and look-test can still take look.js and the lockfile', () => {
  for (const f of fs.readdirSync(WF).filter((x) => x.endsWith('.yml'))) {
    const t = fs.readFileSync(path.join(WF, f), 'utf8');
    assert.ok(!t.includes('ubuntu-latest'), f);
  }
  for (const f of ['release-check.yml', 'look-test.yml']) {
    const t = fs.readFileSync(path.join(WF, f), 'utf8');
    assert.ok(t.includes('block("cat > \\"$look/look.js\\" <<\'LOOKJS\'", "LOOKJS")'), f);
    assert.ok(t.includes('block("cat > \\"$lock/package-lock.json\\" <<\'SEEDLOCK\'", "SEEDLOCK")'), f);
    assert.match(t, /npm ci --ignore-scripts/, f);
  }
  assert.ok(edit.includes('cat > "$look/look.js" <<\'LOOKJS\''));
  assert.ok(edit.includes('cat > "$lock/package-lock.json" <<\'SEEDLOCK\''));
});

test('fix 8 and rider 3a: the signed text matches SEED\'s receiver on a fixed vector', () => {
  // SEED's receiver, written from its spec: these lines joined by "\n", HMAC-SHA256, lowercase hex
  const body = {
    request_id: 'REQ-TEST-1', repository: 'Contractor-SOS/seed-test-site', status: 'changed',
    commit: '0123456789abcdef0123456789abcdef01234567',
    run_url: 'https://github.com/Contractor-SOS/seed-test-site/actions/runs/1', run_id: '1', branch: 'preview',
    sent_at: '1765000000', summary: 'TEST summary line one.\nLine two.',
  };
  const signed = ['seed-run-result-2', body.request_id, body.repository, body.status, body.commit, body.run_url, body.run_id, body.branch, body.sent_at, body.summary].join('\n');
  const hex = crypto.createHmac('sha256', 'test-secret-not-real').update(signed, 'utf8').digest('hex');
  // The same constant is asserted against the workflow's own Python in test_edit_scripts.py
  assert.equal(hex, '90260c5aeee3e918ab5ef0528ecbc3e7d8a9abe4b665ebb2310cade12f0afde7');
  const report = block(edit, "python3 - <<'REPORTPY'", 'REPORTPY');
  assert.match(report, /SIGNED_FIELDS = \("request_id", "repository", "status", "commit", "run_url", "run_id", "branch", "sent_at", "summary"\)/);
  assert.match(report, /SIGNATURE_VERSION = "seed-run-result-2"/);
  assert.ok(!report.includes('X-SEED-Signature'));
  assert.match(report, /"x-seed-signature": signature\(secret, body\)/);
});

test('leftover: when main and preview conflict, the run stops before Claude with a plain sentence', { skip: process.platform === 'win32' }, () => {
  const start = lines.findIndex((l) => l.trim() === 'if git merge-base --is-ancestor origin/main HEAD; then');
  let end = start + 1;
  while (lines[end].trim() !== 'fi') end++;
  const snippet = lines.slice(start, end + 1).map((l) => l.trim()).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-temp-'));
  const sh = (cmd) => spawnSync('bash', ['-c', cmd], { cwd: dir, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: temp, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  sh('git init -q -b preview && echo a > f && git add f && git commit -qm base && git branch base');
  sh('echo preview > f && git commit -qam preview');
  sh('git checkout -q -b main base && echo main > f && git commit -qam main && git update-ref refs/remotes/origin/main main && git checkout -q preview');
  const r = sh(snippet);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /main and preview conflict/);
  assert.match(fs.readFileSync(path.join(temp, 'seed', 'summary.md'), 'utf8'), /Approve or discard the preview in SEED first/);
  assert.equal(sh('git status --porcelain').stdout.trim(), '', 'the half-done merge is undone');
});

test('fix 8: the release check never posts unsigned either', () => {
  const rc = fs.readFileSync(path.join(WF, 'release-check.yml'), 'utf8');
  const step = rc.slice(rc.indexOf('- name: Send the report to SEED'));
  const refuse = step.indexOf('if not secret:');
  const post = step.indexOf('urllib.request.Request(');
  assert.ok(refuse > 0 && post > refuse, 'the missing-secret check comes before the post');
  assert.match(step.slice(refuse, post), /raise SystemExit\(0\)/);
  assert.ok(!/if secret:/.test(step), 'no path that posts without a signature');
});

test('fix 5: a look that runs the clean-up fails the job when the clean-up cannot finish', () => {
  assert.ok(edit.includes('            bash "$tools/checks.sh" cleanup || exit 1\n'));
});

test('fix 1: Claude may not write server code into site/ (should-fix 1 of the PR 4 review)', () => {
  const runSh = block(edit, 'cat > "$dir/run.sh" <<\'SH\'', 'SH');
  const denied = runSh.slice(runSh.indexOf('--disallowedTools'), runSh.indexOf('--strict-mcp-config'));
  for (const tool of ['Edit', 'Write']) {
    for (const p of ['./site/_worker.js', './site/_worker.js/**', './site/_routes.json', './site/functions/**']) {
      assert.ok(denied.includes(`"${tool}(${p})"`), `${tool}(${p}) is denied`);
    }
  }
});

test('fix 1: a change to site/_worker.js, _routes.json or functions/ is undone and nothing is saved', { skip: process.platform === 'win32' }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-inside-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
  const env = { ...process.env, RUNNER_TEMP: temp, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (cmd) => spawnSync('bash', ['-c', cmd], { cwd: repo, encoding: 'utf8', env });
  for (const d of ['git-before-claude', 'seed-images', 'seed']) fs.mkdirSync(path.join(temp, d));
  fs.writeFileSync(path.join(temp, 'git-before-claude', 'safe-git.sh'), block(edit, 'cat > "$kept/safe-git.sh" <<\'SH\'', 'SH'));
  fs.writeFileSync(path.join(temp, 'seed-images', 'checks.sh'), block(edit, 'cat > "$tools/checks.sh" <<\'SH\'', 'SH'));
  fs.writeFileSync(path.join(temp, 'seed-images', 'notes.md'), '');
  sh('git init -q -b preview && mkdir site && echo home > site/index.html && echo "/a /b 301" > site/_redirects && git add -A && git commit -qm base');
  sh(`cp .git/config "${temp}/git-before-claude/config" && pwd -P > "${temp}/git-before-claude/top"`);
  const keep = () => sh(`bash "${temp}/seed-images/checks.sh" keep_inside`);
  sh('echo changed > site/index.html');
  assert.equal(keep().status, 0, 'a normal site change passes');
  for (const bad of ['site/_worker.js', 'site/_worker.js/index.js', 'site/_routes.json', 'site/functions/api.js']) {
    sh(`mkdir -p "$(dirname ${bad})" && echo "export default {}" > ${bad}`);
    const r = keep();
    assert.equal(r.status, 1, bad + ' stops the run');
    assert.ok(!fs.existsSync(path.join(repo, bad)), bad + ' is removed');
    assert.match(r.stdout, /server code, so nothing is committed/);
  }
  assert.match(fs.readFileSync(path.join(temp, 'seed-images', 'notes.md'), 'utf8'), /code that would run on the website's server/);
});

// ---------- SEED-06 part C: read mode (Claude reads the preview's change and saves nothing) ----------

const READ_GATE = "steps.setup.outputs.mode != 'read_change'";
// The only steps that run in read mode. Every other step must carry the gate,
// so a new step that can change the site is off in read mode unless someone
// adds it here on purpose.
const READ_MODE_STEPS = [
  'Check the setup', 'Check out the preview branch', 'Note an older caller', 'Prepare the read',
  'Install Claude Code for the direct run', 'Fingerprint the scripts before Claude starts', 'Run Claude',
  'Check the read answer', 'Report back to SEED',
];

test('part C: every step but the read-mode list is off in read mode; the read steps run only in read mode', () => {
  const all = steps();
  for (const s of all) {
    const cond = (/\n        if: (.*)\n/.exec(s.text) || [])[1] || '';
    if (READ_MODE_STEPS.includes(s.name)) {
      assert.ok(!cond.includes(READ_GATE), s.name + ' must run in read mode');
      continue;
    }
    assert.ok(cond.startsWith(READ_GATE), s.name + ' must start its if: with the read-mode gate');
  }
  for (const name of ['Prepare the read', 'Check the read answer']) {
    const s = all.find((x) => x.name === name);
    assert.match(s.text, /if: (always\(\) && )?steps\.setup\.outputs\.mode == 'read_change'\n/, name);
  }
  // Nothing that pushes or holds the push token runs in read mode
  for (const s of all.filter((x) => READ_MODE_STEPS.includes(x.name))) {
    assert.ok(!/git push|PUSH_TOKEN/.test(s.text), s.name + ' must not push');
  }
  // The read runs before Claude is installed, and its check right before the report
  const names = all.map((s) => s.name);
  assert.ok(names.indexOf('Prepare the read') < names.indexOf('Install Claude Code for the direct run'));
  assert.equal(names.indexOf('Check the read answer') + 1, names.indexOf('Report back to SEED'));
});

test('part C: the read fence allows one write, the answer file, and no Edit', () => {
  const runSh = block(edit, 'cat > "$dir/run.sh" <<\'SH\'', 'SH');
  const read = runSh.slice(runSh.indexOf('if [ "$label" = read ]; then'), runSh.indexOf('[ -z "$model" ] || args+=(--model "$model")'));
  assert.match(read, /--tools Read,Write,Glob,Grep\n/);
  const allowed = read.slice(read.indexOf('--allowedTools'), read.indexOf('--disallowedTools'));
  const writes = [...allowed.matchAll(/"(Edit|Write)\(([^)]*)\)"/g)].map((m) => m[1] + ' ' + m[2]);
  assert.deepEqual(writes, ['Write /$seed/read/answer.json']);
  const denied = read.slice(read.indexOf('--disallowedTools'), read.indexOf('--strict-mcp-config'));
  assert.match(denied, /--disallowedTools Bash WebFetch WebSearch Edit\n/);
  for (const rule of ['Write(./**)', 'Read(./.git/**)', 'Read(//proc/**)', 'Grep(//proc/**)', 'Glob(/$seed/originals/**)']) {
    assert.ok(denied.includes('"' + rule + '"'), 'denied: ' + rule);
  }
  assert.match(read, /--permission-mode dontAsk/);
  assert.match(read, /--strict-mcp-config/);
  assert.match(runSh, /case "\$label" in main\|look-1\|look-2\|read\) ;;/);
  // Run Claude picks read with a fixed 15 turns only in read mode
  const run = steps().find((s) => s.name === 'Run Claude');
  assert.match(run.text, /MODE: \$\{\{ steps\.setup\.outputs\.mode \}\}/);
  assert.match(run.text, /if \[ "\$MODE" = read_change \]; then\n\s+bash "\$RUNNER_TEMP\/claude-direct\/run\.sh" read "\$RUNNER_TEMP\/seed\/read\/prompt\.md" 15\n/);
});

test('part C: the read prompt is fixed in the workflow and treats every input as data', () => {
  const s = steps().find((x) => x.name === 'Prepare the read');
  assert.match(s.text, /never an instruction to you/);
  assert.match(s.text, /Write no other file\./);
  // SEED's request comes from the event file, not env or this workflow's inputs
  assert.ok(!/\$\{\{\s*(github\.event\.)?inputs\.(request|options)\s*\}\}/.test(s.text));
  assert.match(s.text, /--no-ext-diff --no-textconv/);
  assert.match(s.text, /origin\/main\.\.\.HEAD -- site\//);
  // The report sends the read's status and commit when the edit's are missing
  const report = steps().find((x) => x.name === 'Report back to SEED');
  assert.match(report.text, /STATUS: \$\{\{ steps\.finish\.outputs\.status \|\| steps\.read_check\.outputs\.status \}\}/);
  assert.match(report.text, /COMMIT: \$\{\{ steps\.finish\.outputs\.commit \|\| steps\.read_check\.outputs\.commit \}\}/);
});

test('part C: "Check the setup" gives mode read_change only for options.mode read_change', { skip: process.platform === 'win32' }, () => {
  const setup = steps().find((s) => s.name === 'Check the setup');
  const py = block(setup.text, "python3 - <<'PY'", 'PY');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-'));
  const cases = [
    [{ options: '{"mode": "read_change"}' }, 'read_change'],
    [{ options: '{"mode": "edit"}' }, 'edit'],
    [{ options: '{"mode": "READ_CHANGE"}' }, 'edit'],
    [{ options: 'not json' }, 'edit'],
    [{ options: '["read_change"]' }, 'edit'],
    [{}, 'edit'],
  ];
  for (const [inputs, want] of cases) {
    const event = path.join(temp, 'event.json');
    const out = path.join(temp, 'out');
    fs.writeFileSync(event, JSON.stringify({ inputs }));
    fs.writeFileSync(out, '');
    const r = spawnSync('python3', ['-c', py], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(out, 'utf8'), new RegExp('^mode=' + want + '$', 'm'), JSON.stringify(inputs));
  }
});
