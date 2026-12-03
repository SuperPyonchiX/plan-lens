#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function getPort() {
  const value = process.env.PLAN_LENS_PORT ?? '47321';
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PLAN_LENS_PORT must be an integer from 1 to 65535');
  }
  return port;
}

function isRunning(port) {
  const { HOST, SERVICE } = require('../lib/server');
  return new Promise((resolve, reject) => {
    const request = http.get({
      host: HOST,
      port,
      path: '/api/health',
      agent: false,
      signal: AbortSignal.timeout(250),
    }, async (response) => {
      try {
        if (response.statusCode === 200) {
          let body = '';
          for await (const chunk of response) {
            body += chunk.toString('utf8');
            if (body.length > 256) break;
          }
          if (JSON.parse(body).service === SERVICE) return resolve(true);
        } else {
          response.resume();
        }
      } catch {
        // A different service may answer with HTML or close the response.
      }
      reject(new Error('Port ' + port + ' is in use by another service'));
    });
    request.on('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(new Error('Unable to check port ' + port + ': ' + error.message));
    });
  });
}

async function detached(command, args, options = {}) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    ...options,
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

async function ensure(port) {
  if (await isRunning(port)) return;
  await detached(process.execPath, [__filename, 'serve']);
}

async function waitForServer(port, deadline) {
  do {
    if (await isRunning(port)) return;
    await delay(35);
  } while (Date.now() < deadline);
  throw new Error('plan-lens did not start on port ' + port);
}

function openBrowser(url) {
  switch (process.platform) {
    case 'win32':
      return detached('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:PLAN_LENS_BROWSER_URL',
      ], { env: { ...process.env, PLAN_LENS_BROWSER_URL: url } });
    case 'darwin':
      return detached('open', [url]);
    default:
      return detached('xdg-open', [url]);
  }
}

function serverUrl(port) {
  const { HOST } = require('../lib/server');
  return 'http://' + HOST + ':' + port + '/';
}

async function hookInput() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  if (!chunks.length) return {};
  // PowerShell 5.1 のパイプは先頭に UTF-8 BOM を付けるので取り除く
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '')) ?? {};
}

async function readOpened(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function saveOpened(file, value) {
  const temporary = file + '.' + randomUUID();
  try {
    await fs.writeFile(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

async function recoverStaleLock(lockPath) {
  const stale = (info) => info && Date.now() - info.mtimeMs > 30000;
  if (!stale(await fs.stat(lockPath).catch(() => null))) return;
  const recoveryPath = lockPath + '.recovery';
  const recovery = await fs.open(recoveryPath, 'wx', 0o600).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
    return null;
  });
  if (!recovery) return;
  try {
    if (stale(await fs.stat(lockPath).catch(() => null))) await fs.unlink(lockPath);
  } finally {
    await recovery.close();
    await fs.unlink(recoveryPath);
  }
}

async function openOnce(file, agent, id, url, deadline) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lockPath = path.join(path.dirname(file), 'opened.lock');
  let lock;
  while (!lock && Date.now() < deadline) {
    try {
      lock = await fs.open(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await recoverStaleLock(lockPath);
      await delay(25);
    }
  }
  if (!lock) return;
  try {
    const opened = await readOpened(file);
    const ids = Array.isArray(opened[agent]) ? opened[agent] : [];
    if (ids.includes(id)) return;
    await saveOpened(file, { ...opened, [agent]: [...ids, id] });
    try {
      await openBrowser(url);
    } catch (error) {
      await saveOpened(file, opened);
      throw error;
    }
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

async function hook(agent) {
  const deadline = Date.now() + 1500;
  const stop = setTimeout(() => process.exit(0), 1650);
  try {
    if (agent !== 'claude' && agent !== 'codex') return;
    const input = await hookInput();
    const event = input.hook_event_name;
    if (event === 'SessionStart') {
      await ensure(getPort());
      return;
    }
    if (agent === 'claude') {
      if ((event !== 'PreToolUse' && event !== 'PostToolUse') || input.tool_name !== 'ExitPlanMode'
          || typeof input.tool_input?.plan !== 'string') return;
    } else if (event !== 'Stop' || typeof input.last_assistant_message !== 'string'
        || !input.last_assistant_message.includes('<proposed_plan>')) return;

    const port = getPort();
    await ensure(port);
    if (process.env.PLAN_LENS_NO_OPEN === '1') return;
    const id = input.session_id ?? input.sessionId;
    if (typeof id !== 'string' || !id) return;

    const file = path.join(os.homedir(), '.plan-lens', 'opened.json');
    const opened = (await readOpened(file))[agent];
    if (Array.isArray(opened) && opened.includes(id)) return;
    await waitForServer(port, deadline);
    await openOnce(file, agent, id, serverUrl(port) + '#/' + agent + '/' + encodeURIComponent(id), deadline);
  } catch {
    // A hook failure must not affect the agent that invoked it.
  } finally {
    clearTimeout(stop);
  }
}

async function main() {
  const command = process.argv[2] ?? 'serve';
  if (command === 'hook') return hook(process.argv[3]);
  if (command === 'install' || command === 'uninstall') {
    const { configureHooks } = require('../lib/hook-settings');
    return configureHooks(command, process.argv.slice(3), __filename);
  }
  if (command === 'dump') {
    const { createStore } = require('../lib/store');
    const store = createStore();
    await store.scan();
    process.stdout.write(JSON.stringify(store.snapshot(), null, 2) + '\n');
    return;
  }
  const port = getPort();
  switch (command) {
    case 'serve': {
      const { startServer } = require('../lib/server');
      const server = startServer(port);
      await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      process.stdout.write('plan-lens: ' + serverUrl(port) + '\n');
      break;
    }
    case 'ensure':
      await ensure(port);
      break;
    case 'open':
      await ensure(port);
      await waitForServer(port, Date.now() + 1500);
      await openBrowser(serverUrl(port));
      break;
    default:
      throw new Error('Usage: plan-lens [serve | ensure | open | dump | hook <agent> | install [--claude] [--codex] [--dry-run] | uninstall]');
  }
}

main().catch((error) => {
  process.stderr.write('plan-lens: ' + error.message + '\n');
  process.exitCode = 1;
});
