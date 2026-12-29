'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { HOST, startServer } = require('../lib/server');
const { createStore } = require('../lib/store');

async function temporaryHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-lens-store-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PLAN_LENS_DAYS: process.env.PLAN_LENS_DAYS };
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.PLAN_LENS_DAYS;
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  });
  return home;
}

const timestamp = (second) => `2026-09-02T12:00:${String(second).padStart(2, '0')}.000Z`;
const jsonl = (records) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

async function writeLog(file, records) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, jsonl(records));
}

function archivePath(home, agent, id) {
  return path.join(home, '.plan-lens', 'archive', agent, id + '.json');
}

test('Claude merges identical drafts and submissions, then applies the following approval', async (t) => {
  const home = await temporaryHome(t);
  const transcript = path.join(home, '.claude', 'projects', 'fixture', 'claude-fixture.jsonl');
  const planFile = path.join(home, '.claude', 'plans', 'fixture.md');
  const initial = '# 調査\n元の条件';
  const revised = '# 実装\n更新した条件';
  const draft = (second, content, filePath = planFile) => ({
    timestamp: timestamp(second), toolUseResult: { type: second === 1 ? 'create' : 'update', content, filePath },
  });
  const submit = (second, id, plan) => ({
    timestamp: timestamp(second), message: { content: [{ type: 'tool_use', id, name: 'ExitPlanMode', input: { plan } }] },
  });
  await writeLog(transcript, [
    { sessionId: 'claude-fixture', cwd: '/projects/sample', gitBranch: 'fixture', timestamp: timestamp(0) },
    draft(1, initial),
    draft(2, revised, path.join(home, 'plans', 'unrelated.md')),
    draft(3, initial),
    draft(4, revised),
    submit(5, 'exit-fixture', revised),
  ]);
  await writeLog(path.join(path.dirname(transcript), 'subagents', 'agent-fixture.jsonl'), [draft(1, '# Subagent')]);

  const store = createStore();
  assert.equal(await store.scan(), true);
  assert.equal(store.snapshot().length, 1);
  let session = store.get('claude', 'claude-fixture');
  assert.deepEqual(session.versions.map(({ n, status, text }) => ({ n, status, text })), [
    { n: 1, status: 'draft', text: initial },
    { n: 2, status: 'submitted', text: revised },
  ]);
  assert.deepEqual(session.versions[1].source, { path: transcript, line: 6 });
  const appended = jsonl([{
    timestamp: timestamp(6),
    message: { content: [{ type: 'tool_result', tool_use_id: 'exit-fixture', content: 'User has approved your plan.' }] },
  }, draft(7, initial)]);
  await fs.appendFile(transcript, appended);
  assert.equal(await store.scan(), true);
  assert.equal(await store.scan(), false);
  session = store.get('claude', 'claude-fixture');
  assert.deepEqual(session.versions.map(({ status }) => status), ['draft', 'approved']);
  const archive = JSON.parse(await fs.readFile(archivePath(home, 'claude', 'claude-fixture'), 'utf8'));
  const { versions, ...metadata } = session;
  assert.deepEqual(archive, { metadata, versions });
  assert.match(await fs.readFile(transcript, 'utf8'), /User has approved/);
});

test('Codex prefers Plan items and preserves fallback plans from other turns without duplicate text', async (t) => {
  const home = await temporaryHome(t);
  const transcript = path.join(home, '.codex', 'sessions', '2026', '09', '02', 'rollout-codex-fixture.jsonl');
  const first = '# 実装計画\nPlan item';
  const second = '# 検証計画\n旧形式';
  const context = (second, turn_id) => ({
    timestamp: timestamp(second), type: 'turn_context', payload: { turn_id, collaboration_mode: { mode: 'plan' } },
  });
  const fallback = (second, text) => ({
    timestamp: timestamp(second), type: 'response_item', payload: {
      role: 'assistant', content: [{ type: 'output_text', text: `導入<proposed_plan>${text}</proposed_plan>` }],
    },
  });
  const item = (second, turn_id, text) => ({
    timestamp: timestamp(second), type: 'event_msg', payload: {
      type: 'item_completed', turn_id, item: { type: 'Plan', text },
    },
  });
  await writeLog(transcript, [
    { timestamp: timestamp(0), type: 'session_meta', payload: { id: 'codex-fixture', cwd: '/projects/sample', git: { branch: 'fixture' } } },
    context(1, 'turn-one'),
    fallback(2, first),
  ]);
  const store = createStore();
  await store.scan();
  assert.equal(store.get('codex', 'codex-fixture').versions[0].source.line, 3);

  await fs.appendFile(transcript, jsonl([
    item(3, 'turn-one', first),
    fallback(4, first),
    context(5, 'turn-two'),
    fallback(6, second),
    context(7, 'turn-three'),
    item(8, 'turn-three', first),
  ]));
  const archivedLog = path.join(home, '.codex', 'archived_sessions', 'nested', path.basename(transcript));
  await fs.mkdir(path.dirname(archivedLog), { recursive: true });
  await fs.copyFile(transcript, archivedLog);
  await store.scan();
  const versions = store.get('codex', 'codex-fixture').versions;
  assert.deepEqual(versions.map(({ n, text, status, turnId, mode, source }) => (
    [n, text, status, turnId, mode, source.line, source.kind]
  )), [
    [1, first, 'plan', 'turn-one', 'plan', 4, 'plan-item'],
    [2, second, 'plan', 'turn-two', 'plan', 7, 'proposed-plan'],
  ]);
});

test('archive keeps old versions through pruning, restart, log rotation and a concurrent scan', async (t) => {
  const home = await temporaryHome(t);
  const transcript = path.join(home, '.claude', 'projects', 'fixture', 'rotate.jsonl');
  const draft = (second, text) => ({
    sessionId: 'rotate', cwd: '/projects/fixture', timestamp: timestamp(second),
    toolUseResult: { type: 'create', filePath: path.join(home, '.claude', 'plans', 'fixture.md'), content: text },
  });
  const old = '# 控えに保存した計画';
  const current = '# 新しい計画';
  await writeLog(transcript, [draft(1, old)]);
  await Promise.all([createStore().scan(), createStore().scan()]);
  const archive = archivePath(home, 'claude', 'rotate');
  const original = await fs.readFile(archive, 'utf8');

  const oldDate = new Date('2000-01-01T00:00:00Z');
  await fs.utimes(transcript, oldDate, oldDate);
  await fs.utimes(archive, oldDate, oldDate);
  const ignored = path.join(path.dirname(transcript), 'ignored.jsonl');
  await writeLog(ignored, [{ ...draft(2, '# 期限外のログ'), sessionId: 'ignored' }]);
  await fs.utimes(ignored, oldDate, oldDate);
  process.env.PLAN_LENS_DAYS = '1';
  const restarted = createStore();
  await restarted.scan();
  assert.deepEqual(restarted.list().map(({ id, versionCount }) => [id, versionCount]), [['rotate', 1]]);
  assert.equal(await fs.readFile(archive, 'utf8'), original);

  await writeLog(transcript, [draft(3, current)]);
  assert.equal(await restarted.scan(), true);
  await fs.unlink(transcript);
  assert.equal(await restarted.scan(), false);

  const server = startServer(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const response = await fetch(`http://${HOST}:${server.address().port}/api/session/claude/rotate`, {
    headers: { Connection: 'close' },
  });
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.deepEqual(session.versions.map(({ n, text }) => [n, text]), [[1, old], [2, current]]);
});

test('watch finds plans in open logs, moved directories and roots created later without a full scan', async (t) => {
  const home = await temporaryHome(t);
  const projects = path.join(home, '.claude', 'projects');
  const record = (id, text) => ({
    sessionId: id, cwd: '/projects/fixture', timestamp: timestamp(1),
    ...(text && { toolUseResult: { type: 'create', filePath: path.join(home, '.claude', 'plans', 'fixture.md'), content: text } }),
  });
  const open = path.join(projects, 'fixture', 'open.jsonl');
  await writeLog(open, [record('open')]);
  const store = createStore();
  await store.scan();
  let notify;
  t.after(store.watch(() => notify?.()));
  const found = async (agent, id) => {
    const deadline = AbortSignal.timeout(8000);
    while (!store.get(agent, id)) {
      await new Promise((resolve, reject) => {
        notify = resolve;
        deadline.addEventListener('abort', () => reject(new Error(`${id} was not found`)), { once: true });
      });
    }
  };
  // The first poll checks every log. Later polls must find the changes on their own.
  await new Promise((resolve) => setTimeout(resolve, 3500));

  const handle = await fs.open(open, 'a');
  try {
    await handle.write(jsonl([record('open', '# 開いたままのログの計画')]));
    await found('claude', 'open');
  } finally {
    await handle.close();
  }

  const moved = path.join(home, 'elsewhere');
  await writeLog(path.join(moved, 'moved.jsonl'), [record('moved', '# 移動した計画')]);
  await fs.rename(moved, path.join(projects, 'moved'));
  await found('claude', 'moved');

  await writeLog(path.join(home, '.codex', 'sessions', '2026', 'rollout-late.jsonl'), [
    { timestamp: timestamp(2), type: 'session_meta', payload: { id: 'late', cwd: '/projects/fixture' } },
    { timestamp: timestamp(3), type: 'event_msg', payload: { type: 'item_completed', turn_id: 'one', item: { type: 'Plan', text: '# 後からできた場所の計画' } } },
  ]);
  await found('codex', 'late');
});
