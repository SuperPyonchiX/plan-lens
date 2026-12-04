'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cli = path.join(__dirname, '..', 'bin', 'plan-lens.js');

function command(agent) {
  return 'node "' + cli.split(path.sep).join('/') + '" hook ' + agent;
}

async function makeHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-lens-hooks-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

function runCli(home, args, { input = '', env = {}, preload } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const flags = preload ? ['--require', preload] : [];
    const child = execFile(process.execPath, [...flags, cli, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, ...env },
      timeout: 5000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      resolve({ code: error?.code ?? 0, stdout, stderr, elapsed: performance.now() - startedAt });
    });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

async function readJson(file) {
  return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

async function backupTexts(file) {
  const dir = path.dirname(file);
  const names = await fs.readdir(dir);
  return Promise.all(names.filter(name => name.startsWith(path.basename(file) + '.plan-lens-backup-'))
    .sort()
    .map(name => fs.readFile(path.join(dir, name), 'utf8')));
}

test('install dry-run shows both hook diffs without changing the home directory', async t => {
  const home = await makeHome(t);
  await fs.mkdir(path.join(home, '.claude'));
  await fs.mkdir(path.join(home, '.codex'));
  const result = await runCli(home, ['install', '--dry-run']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /\+\+\+ .*\.claude[\\/]settings\.json/);
  assert.match(result.stdout, /\+\+\+ .*\.codex[\\/]hooks\.json/);
  assert.match(result.stdout, /^\+.*"PreToolUse"/m);
  assert.match(result.stdout, /^\+.*"Stop"/m);
  assert.deepEqual((await fs.readdir(home)).sort(), ['.claude', '.codex']);
  assert.deepEqual(await fs.readdir(path.join(home, '.claude')), []);
  assert.deepEqual(await fs.readdir(path.join(home, '.codex')), []);
});

test('install skips an agent that is not used on this PC', async t => {
  const home = await makeHome(t);
  await fs.mkdir(path.join(home, '.claude'));
  const result = await runCli(home, ['install']);
  assert.equal(result.code, 0, result.stderr);
  await fs.stat(path.join(home, '.claude', 'settings.json'));
  await assert.rejects(fs.stat(path.join(home, '.codex')), { code: 'ENOENT' });
});

test('install replaces a registration left at an old location instead of adding a second one', async t => {
  const home = await makeHome(t);
  const file = path.join(home, '.claude', 'settings.json');
  const other = { matcher: 'Write', hooks: [{ type: 'command', command: 'original', timeout: 8 }] };
  const old = { type: 'command', command: 'node "/old/place/bin/plan-lens.js" hook claude', timeout: 5 };
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify({ hooks: {
    PreToolUse: [other, { matcher: 'ExitPlanMode', hooks: [old] }],
    SessionStart: [{ hooks: [old] }],
  } }));
  const result = await runCli(home, ['install', '--claude']);
  assert.equal(result.code, 0, result.stderr);
  const hook = { type: 'command', command: command('claude'), timeout: 5 };
  assert.deepEqual(await readJson(file), { hooks: {
    PreToolUse: [other, { matcher: 'ExitPlanMode', hooks: [hook] }],
    SessionStart: [{ hooks: [hook] }],
  } });
});

test('install preserves settings and BOM, makes backups, and is idempotent', async t => {
  const home = await makeHome(t);
  const claude = path.join(home, '.claude', 'settings.json');
  const codex = path.join(home, '.codex', 'hooks.json');
  await fs.mkdir(path.dirname(claude));
  const existing = { matcher: 'Write', hooks: [{ type: 'command', command: 'original', timeout: 8 }] };
  const initial = { env: { USER_SETTING: 'keep' }, hooks: { PreToolUse: [existing] } };
  const original = '\uFEFF' + JSON.stringify(initial) + '\n';
  await fs.writeFile(claude, original);

  const preview = await runCli(home, ['install', '--claude', '--dry-run']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.doesNotMatch(preview.stdout, /USER_SETTING|\.codex/);
  assert.equal(await fs.readFile(claude, 'utf8'), original);
  assert.deepEqual(await backupTexts(claude), []);

  const first = await runCli(home, ['install', '--claude']);
  assert.equal(first.code, 0, first.stderr);
  await assert.rejects(fs.stat(codex), { code: 'ENOENT' });
  const installed = await fs.readFile(claude, 'utf8');
  assert.ok(installed.startsWith('\uFEFF'));
  const settings = await readJson(claude);
  const hook = { type: 'command', command: command('claude'), timeout: 5 };
  assert.deepEqual(settings, {
    env: initial.env,
    hooks: {
      PreToolUse: [existing, { matcher: 'ExitPlanMode', hooks: [hook] }],
      SessionStart: [{ hooks: [hook] }],
    },
  });
  assert.deepEqual(await backupTexts(claude), [original]);

  await fs.mkdir(path.dirname(codex));
  const second = await runCli(home, ['install']);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(await fs.readFile(claude, 'utf8'), installed);
  assert.deepEqual(await backupTexts(claude), [original]);
  const codexHook = { type: 'command', command: command('codex'), timeout: 5 };
  assert.deepEqual(await readJson(codex), {
    hooks: { SessionStart: [{ hooks: [codexHook] }], Stop: [{ hooks: [codexHook] }] },
  });

  const repeated = await runCli(home, ['install', '--dry-run']);
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.equal(repeated.stdout, '');

  const uninstall = await runCli(home, ['uninstall']);
  assert.equal(uninstall.code, 0, uninstall.stderr);
  assert.deepEqual(await readJson(claude), initial);
  assert.ok((await fs.readFile(claude, 'utf8')).startsWith('\uFEFF'));
  assert.deepEqual(await readJson(codex), { hooks: {} });
  assert.deepEqual(await backupTexts(claude), [original, installed]);
});

test('uninstall removes old plan-lens commands without touching other hooks in the same group', async t => {
  const home = await makeHome(t);
  const file = path.join(home, '.claude', 'settings.json');
  const other = { type: 'command', command: 'original', timeout: 7 };
  const group = { matcher: 'ExitPlanMode|Write|Edit', hooks: [other] };
  const oldHook = { type: 'command', command: 'node "/old/bin/plan-lens.js" hook claude', timeout: 2 };
  const original = JSON.stringify({ hooks: { PostToolUse: [{ ...group, hooks: [oldHook, other] }], Stop: [] } });
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, original);

  for (let index = 0; index < 2; index++) {
    const result = await runCli(home, ['uninstall']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await readJson(file), { hooks: { PostToolUse: [group], Stop: [] } });
    assert.deepEqual(await backupTexts(file), [original]);
  }
});

test('install and uninstall stop before changing either settings file when selected JSON includes comments', async t => {
  const home = await makeHome(t);
  const claude = path.join(home, '.claude', 'settings.json');
  const codex = path.join(home, '.codex', 'hooks.json');
  await fs.mkdir(path.dirname(claude));
  await fs.mkdir(path.dirname(codex));
  const good = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: command('claude') }] }] } });
  const bad = '\uFEFF{\n // keep this comment\n "hooks": {}\n}\n';
  await fs.writeFile(claude, good);
  await fs.writeFile(codex, bad);

  for (const args of [['install'], ['install', '--dry-run'], ['uninstall']]) {
    const result = await runCli(home, args);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /hooks\.json: invalid JSON/);
    assert.equal(await fs.readFile(claude, 'utf8'), good);
    assert.equal(await fs.readFile(codex, 'utf8'), bad);
    assert.deepEqual(await backupTexts(claude), []);
    assert.deepEqual(await backupTexts(codex), []);
  }
});

async function hookHarness(t) {
  const home = await makeHome(t);
  const opens = path.join(home, 'browser-opens.ndjson');
  const preload = path.join(home, 'mock-browser.cjs');
  const opened = path.join(home, '.plan-lens', 'opened.json');
  await fs.writeFile(preload, `
    const { appendFileSync } = require('node:fs');
    const { EventEmitter } = require('node:events');
    require('node:child_process').spawn = (command, args, options) => {
      // detached な powershell.exe はコマンドを実行せず終わるので、ブラウザ起動に使ってはならない
      if (/powershell/i.test(command)) throw new Error('powershell must not be used to open the browser');
      const url = args[args.length - 1];
      appendFileSync(${JSON.stringify(opens)}, JSON.stringify(url) + '\\n');
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    };
  `);
  let healthChecks = 0;
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/api/health');
    healthChecks++;
    response.end('{"service":"plan-lens"}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return {
    home, opens, opened, port,
    checks: () => healthChecks,
    invoke: async (agent, input, env = {}) => {
      const result = await runCli(home, ['hook', agent], {
        input: typeof input === 'string' ? input : JSON.stringify(input),
        env: { PLAN_LENS_PORT: String(port), PLAN_LENS_NO_OPEN: '0', ...env },
        preload,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '');
      assert.ok(result.elapsed <= 1800, `hook took ${result.elapsed} ms`);
    },
  };
}

test('hooks exit silently without a health check when event conditions fail', async t => {
  const harness = await hookHarness(t);
  const cases = [
    ['other', { hook_event_name: 'SessionStart' }],
    ['claude', '{ malformed'],
    ['claude', { hook_event_name: 'Stop', tool_name: 'ExitPlanMode', tool_input: { plan: 'Plan' } }],
    ['claude', { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { plan: 'Plan' } }],
    ['claude', { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: {} }],
    ['codex', { hook_event_name: 'Stop', last_assistant_message: 'A normal message' }],
    ['codex', { hook_event_name: 'PreToolUse', last_assistant_message: '<proposed_plan>' }],
  ];
  for (const [agent, input] of cases) await harness.invoke(agent, input);
  assert.equal(harness.checks(), 0);
  await assert.rejects(fs.stat(harness.opened), { code: 'ENOENT' });
  await assert.rejects(fs.stat(harness.opens), { code: 'ENOENT' });
});

test('hook input with a UTF-8 BOM (PowerShell 5.1 pipe) is still handled', async t => {
  const harness = await hookHarness(t);
  await harness.invoke('claude', '﻿' + JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'bom' }));
  assert.equal(harness.checks(), 1);
});

test('SessionStart only ensures and plan events open the browser once per agent and session', async t => {
  const harness = await hookHarness(t);
  const session = {
    session_id: 'example/session',
    transcript_path: path.join(harness.home, 'absent.jsonl'),
  };
  const claude = { ...session, tool_name: 'ExitPlanMode', tool_input: { plan: 'A plan' } };
  const codex = { ...session, last_assistant_message: '<proposed_plan>A plan</proposed_plan>' };
  await harness.invoke('claude', { ...claude, hook_event_name: 'SessionStart' });
  await harness.invoke('codex', { ...codex, hook_event_name: 'SessionStart' });
  assert.equal(harness.checks(), 2);
  await assert.rejects(fs.stat(harness.opened), { code: 'ENOENT' });
  await assert.rejects(fs.stat(harness.opens), { code: 'ENOENT' });

  await harness.invoke('claude', { ...claude, hook_event_name: 'PreToolUse' }, { PLAN_LENS_NO_OPEN: '1' });
  assert.equal(harness.checks(), 3);
  await assert.rejects(fs.stat(harness.opens), { code: 'ENOENT' });

  await harness.invoke('claude', { ...claude, hook_event_name: 'PreToolUse' });
  await harness.invoke('claude', { ...claude, hook_event_name: 'PostToolUse' });
  await harness.invoke('claude', { ...claude, session_id: 'post-tool', hook_event_name: 'PostToolUse' });
  await harness.invoke('codex', { ...codex, hook_event_name: 'Stop' });
  await harness.invoke('codex', { ...codex, hook_event_name: 'Stop' });
  assert.deepEqual(await readJson(harness.opened), { claude: ['example/session', 'post-tool'], codex: ['example/session'] });
  const urls = (await fs.readFile(harness.opens, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(urls, [
    `http://127.0.0.1:${harness.port}/#/claude/example%2Fsession`,
    `http://127.0.0.1:${harness.port}/#/claude/post-tool`,
    `http://127.0.0.1:${harness.port}/#/codex/example%2Fsession`,
  ]);
});
