'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function archiveName(id) {
  const encoded = encodeURIComponent(id);
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(encoded)) {
    return '%' + encoded.charCodeAt(0).toString(16).toUpperCase() + encoded.slice(1) + '.json';
  }
  return encoded + '.json';
}

async function readArchive(file) {
  try {
    const { metadata, versions } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (typeof metadata?.agent === 'string' && typeof metadata.id === 'string' && metadata.id
      && Array.isArray(versions) && versions.length && versions.every((version, index) =>
        version?.n === index + 1 && typeof version.text === 'string' && typeof version.source?.path === 'string'
        && Number.isInteger(version.source.line))) {
      return { ...metadata, versions };
    }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
  return null;
}

async function loadArchives(root, agents) {
  const sessions = [];
  for (const agent of agents) {
    const directory = path.join(root, agent);
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const session = await readArchive(path.join(directory, entry.name));
      if (session?.agent === agent && archiveName(session.id) === entry.name) sessions.push(session);
    }
  }
  return sessions;
}

async function acquire(file) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      return await fs.open(file, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stale = (stat) => stat && Date.now() - stat.mtimeMs > 30000;
    if (stale(await fs.stat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    }))) {
      const recovery = file + '.recovery';
      const guard = await fs.open(recovery, 'wx', 0o600).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (guard) {
        try {
          const stat = await fs.stat(file).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (stale(stat)) await fs.unlink(file);
        } finally {
          await guard.close();
          await fs.unlink(recovery);
        }
        continue;
      }
    }
    if (Date.now() >= deadline) throw new Error('Archive is locked: ' + file);
    await delay(20);
  }
}

async function saveArchive(root, live, merge) {
  const directory = path.join(root, live.agent);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, archiveName(live.id));
  const lockPath = file + '.lock';
  const lock = await acquire(lockPath);
  try {
    // Read again under the lock so a concurrent dump or server cannot lose a version.
    const previous = await readArchive(file);
    if (previous === null) return live;
    const session = merge(previous, live);
    if (session === previous) return session;
    const { versions, ...metadata } = session;
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify({ metadata, versions }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, file);
    } finally {
      await fs.unlink(temporary).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    return session;
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

module.exports = { loadArchives, saveArchive };
