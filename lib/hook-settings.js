'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const targets = {
  claude: {
    file: ['.claude', 'settings.json'],
    events: { SessionStart: {}, PreToolUse: { matcher: 'ExitPlanMode' } },
  },
  codex: {
    file: ['.codex', 'hooks.json'],
    events: { SessionStart: {}, Stop: {} },
  },
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readText(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function parseSettings(file, raw) {
  if (raw === null) return {};
  let settings;
  try {
    settings = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw);
  } catch {
    throw new Error(file + ': invalid JSON (JSON comments are unsupported)');
  }
  if (!isObject(settings) || (Object.hasOwn(settings, 'hooks') && !isObject(settings.hooks))) {
    throw new Error(file + ': expected a JSON object with an optional hooks object');
  }
  return settings;
}

function installHooks(settings, events, command, file) {
  const hooks = settings.hooks ??= {};
  for (const [event, group] of Object.entries(events)) {
    if (!Object.hasOwn(hooks, event)) hooks[event] = [];
    const registrations = hooks[event];
    if (!Array.isArray(registrations)) {
      throw new Error(file + ': hooks.' + event + ' must be an array');
    }
    const registered = registrations.some(entry => (entry?.matcher ?? '') === (group.matcher ?? '')
      && Array.isArray(entry?.hooks) && entry.hooks.some(hook => hook?.command === command));
    if (!registered) registrations.push({ ...group, hooks: [{ type: 'command', command, timeout: 5 }] });
  }
}

function uninstallHooks(settings) {
  if (!settings.hooks) return;
  for (const [event, registrations] of Object.entries(settings.hooks)) {
    if (!Array.isArray(registrations)) continue;
    const remaining = [];
    for (const entry of registrations) {
      if (!Array.isArray(entry?.hooks)) {
        remaining.push(entry);
        continue;
      }
      const hooks = entry.hooks.filter(hook => typeof hook?.command !== 'string'
        || !hook.command.includes('plan-lens.js" hook'));
      if (hooks.length === entry.hooks.length) remaining.push(entry);
      else if (hooks.length) remaining.push({ ...entry, hooks });
    }
    if (remaining.length || !registrations.length) settings.hooks[event] = remaining;
    else delete settings.hooks[event];
  }
}

async function writeSettings({ file, raw, after }) {
  const temporary = file + '.plan-lens-' + randomUUID() + '.tmp';
  const unchanged = async () => {
    if (await readText(file) !== raw) throw new Error(file + ': settings changed during the operation');
  };
  await unchanged();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const mode = raw === null ? 0o600 : (await fs.stat(file)).mode & 0o777;
  try {
    await fs.writeFile(temporary, (raw?.startsWith('\uFEFF') ? '\uFEFF' : '') + after, {
      flag: 'wx',
      mode,
    });
    if (raw !== null) {
      const date = new Date().toISOString().replace(/[:.]/g, '-');
      await fs.writeFile(file + '.plan-lens-backup-' + date, raw, { flag: 'wx', mode: 0o600 });
    }
    await unchanged();
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

async function configureHooks(action, args, script) {
  const flags = new Set(args);
  const validFlags = action === 'install' ? ['--claude', '--codex', '--dry-run'] : [];
  if (args.some(flag => !validFlags.includes(flag))) {
    throw new Error(action === 'install' ? 'Usage: plan-lens install [--claude] [--codex] [--dry-run]'
      : 'Usage: plan-lens uninstall');
  }
  const agents = Object.keys(targets);
  const selected = agents.filter(agent => flags.has('--' + agent));
  // Read and validate all selected settings before any write.
  const changes = [];
  for (const agent of selected.length ? selected : agents) {
    const target = targets[agent];
    const file = path.join(os.homedir(), ...target.file);
    const raw = await readText(file);
    const settings = parseSettings(file, raw);
    const before = raw === null ? '' : JSON.stringify(settings, null, 2) + '\n';
    if (action === 'install') {
      // そのエージェントを使っていない PC では設定ファイルを新しく作らない
      if (raw === null && !require('node:fs').existsSync(path.dirname(file))) continue;
      const command = 'node "' + script.split(path.sep).join('/') + '" hook ' + agent;
      // 置き場所が変わった古い登録を先に外してから登録する（二重登録を防ぐ）
      uninstallHooks(settings);
      installHooks(settings, target.events, command, file);
    } else {
      if (raw === null) continue;
      uninstallHooks(settings);
    }
    const after = JSON.stringify(settings, null, 2) + '\n';
    if (after !== before) changes.push({ file, raw, before, after });
  }

  if (flags.has('--dry-run')) {
    const { createTwoFilesPatch } = require('../vendor/diff.min.js');
    for (const { file, raw, before, after } of changes) {
      process.stdout.write(createTwoFilesPatch(raw === null ? '/dev/null' : file, file,
        before, after, undefined, undefined, { context: 0 }));
    }
    return;
  }
  for (const change of changes) await writeSettings(change);
}

module.exports = { configureHooks };
