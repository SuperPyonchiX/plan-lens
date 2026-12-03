const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadArchives, saveArchive } = require('./archive');

const adaptersDirectory = path.join(__dirname, 'adapters');
const adapters = fs.readdirSync(adaptersDirectory, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
  .map((entry) => require(path.join(adaptersDirectory, entry.name)));
const dayInMilliseconds = 24 * 60 * 60 * 1000;

function quietFileError(error) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code);
}

async function* findFiles(adapter, root, directory = root) {
  let entries;
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!quietFileError(error)) throw error;
    return;
  }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && (!adapter.shouldDescend || adapter.shouldDescend(file, root))) {
      yield* findFiles(adapter, root, file);
    } else if (entry.isFile() && (!adapter.acceptsFile || adapter.acceptsFile(file, root))) {
      yield file;
    }
  }
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function confinedFile(adapter, root, file) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) return undefined;
  const absolute = path.resolve(file);
  if (!isInside(root, absolute) || (adapter.acceptsFile && !adapter.acceptsFile(absolute, root))) return undefined;
  try {
    const realRoot = await fs.promises.realpath(root);
    const realFile = await fs.promises.realpath(absolute);
    const logicalFile = path.join(root, path.relative(realRoot, realFile));
    if (isInside(realRoot, realFile) && (!adapter.acceptsFile || adapter.acceptsFile(logicalFile, root))) return absolute;
  } catch (error) {
    if (!quietFileError(error)) throw error;
  }
  return undefined;
}

function timestamp(value) {
  return Date.parse(value) || 0;
}

function sessionKey(agent, id) {
  return `${agent}\0${id}`;
}

function titleFrom(text) {
  const lines = text.split(/\r?\n/);
  let fence;
  let firstLine = '';
  let previousLine = '';
  for (const line of lines) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      previousLine = '';
      continue;
    }
    const heading = line.match(/^ {0,3}#{1,6}[\t ]+(.+?)(?:[\t ]+#+)?[\t ]*$/);
    if (heading) return heading[1];
    if (previousLine && /^ {0,3}(=+|-+)[\t ]*$/.test(line)) return previousLine;
    previousLine = line.trim();
    if (!firstLine && previousLine) firstLine = previousLine;
  }
  return firstLine;
}

function preferVersion(previous, candidate) {
  if (candidate.source.kind === 'plan-item' && previous.source.kind !== 'plan-item') return true;
  if (candidate.status === 'draft' || candidate.status === 'plan') return false;
  if (previous.status === 'draft') return true;
  const elapsed = timestamp(candidate.timestamp) - timestamp(previous.timestamp);
  return elapsed > 0 || (elapsed === 0 && previous.status === 'submitted' && candidate.status !== 'submitted');
}

function mergeVersions(previous, candidates) {
  const versions = previous.slice();
  const indices = new Map(versions.map((version, index) => [version.text, index]));
  for (const candidate of candidates) {
    const index = indices.get(candidate.text);
    if (index === undefined) {
      indices.set(candidate.text, versions.length);
      versions.push({ ...candidate, n: versions.length + 1 });
    } else if (preferVersion(versions[index], candidate)) {
      versions[index] = { ...candidate, n: versions[index].n };
    }
  }
  return versions.length === previous.length && versions.every((version, index) => version === previous[index])
    ? previous
    : versions;
}

function sessionWithVersions(metadata, versions) {
  const updatedAt = versions.reduce((latest, version) => timestamp(version.timestamp) > timestamp(latest)
    ? version.timestamp
    : latest, versions.at(-1).timestamp);
  return {
    ...metadata,
    updatedAt,
    title: titleFrom(versions.at(-1).text),
    versions,
  };
}

function materialize(adapter, logs) {
  const first = logs[0];
  const extracted = logs.flatMap((log) => log.candidates);
  const candidates = adapter.resolveCandidates?.(extracted) ?? extracted;
  if (logs.length > 1) candidates.sort((left, right) => timestamp(left.timestamp) - timestamp(right.timestamp));
  const versions = mergeVersions([], candidates);
  if (!versions.length) return undefined;
  let gitBranch = null;
  for (const log of logs) gitBranch = log.gitBranch || gitBranch;
  return sessionWithVersions({
    agent: adapter.id,
    id: first.id,
    cwd: logs.find((log) => log.cwd)?.cwd ?? null,
    gitBranch,
    startedAt: first.startedAt ?? versions[0].timestamp,
  }, versions);
}

function mergeSessions(previous, live) {
  if (!previous) return live;
  const versions = mergeVersions(previous.versions, live.versions);
  const cwd = previous.cwd ?? live.cwd;
  const startedAt = previous.startedAt && (!live.startedAt || timestamp(previous.startedAt) <= timestamp(live.startedAt))
    ? previous.startedAt
    : live.startedAt;
  const gitBranch = live.gitBranch && timestamp(live.updatedAt) >= timestamp(previous.updatedAt)
    ? live.gitBranch
    : previous.gitBranch ?? live.gitBranch;
  if (versions === previous.versions && cwd === previous.cwd && gitBranch === previous.gitBranch
    && startedAt === previous.startedAt) return previous;
  return sessionWithVersions({ agent: previous.agent, id: previous.id, cwd, gitBranch, startedAt }, versions);
}

function buildIndex(files) {
  const grouped = new Map();
  for (const { adapter, parsed } of files.values()) {
    const log = parsed.session;
    if (!log.id || !log.candidates.length) continue;
    const key = sessionKey(adapter.id, log.id);
    if (!grouped.has(key)) grouped.set(key, { adapter, logs: [] });
    grouped.get(key).logs.push(log);
  }

  const sessions = new Map();
  for (const [key, { adapter, logs }] of grouped) {
    logs.sort((left, right) => timestamp(left.startedAt) - timestamp(right.startedAt));
    const session = materialize(adapter, logs);
    if (session) sessions.set(key, session);
  }
  return sessions;
}

function getDays() {
  const value = process.env.PLAN_LENS_DAYS;
  const days = Number(value);
  return value && Number.isFinite(days) && days >= 0 ? days : 30;
}

function createStore({ days = getDays() } = {}) {
  const archiveRoot = path.join(os.homedir(), '.plan-lens', 'archive');
  let archives;
  let indexedFiles;
  let sessions = new Map();
  let comparison = '[]';
  let currentScan;

  function snapshot() {
    return [...sessions.values()].sort((left, right) => timestamp(right.updatedAt) - timestamp(left.updatedAt)
      || sessionKey(left.agent, left.id).localeCompare(sessionKey(right.agent, right.id)));
  }

  async function refresh() {
    const initial = !archives;
    if (initial) {
      const saved = await loadArchives(archiveRoot, adapters.map((adapter) => adapter.id));
      archives = new Map(saved.map((session) => [sessionKey(session.agent, session.id), session]));
    }
    const cutoff = Date.now() - dayInMilliseconds * days;
    const next = new Map();
    let readAny = false;
    for (const adapter of adapters) {
      for (const root of adapter.roots()) {
        for await (const file of findFiles(adapter, root)) {
          const existing = indexedFiles?.get(file);
          try {
            const stat = await fs.promises.lstat(file);
            if (!stat.isFile() || stat.mtimeMs < cutoff) continue;
            const sameFile = existing?.stat.ino === stat.ino && existing?.stat.dev === stat.dev
              && existing?.stat.birthtimeMs === stat.birthtimeMs;
            if (sameFile && existing.stat.size === stat.size && existing.stat.mtimeMs === stat.mtimeMs) {
              next.set(file, existing);
              continue;
            }
            const previous = sameFile && existing.stat.size < stat.size ? existing.parsed : undefined;
            const parsed = await adapter.parseFile(file, previous?.cursor.offset ?? 0, { previous, endOffset: stat.size });
            next.set(file, { adapter, parsed, stat });
            readAny = true;
          } catch (error) {
            if (!quietFileError(error)) throw error;
            if (existing && error.code !== 'ENOENT') next.set(file, existing);
          }
        }
      }
    }
    if (indexedFiles && !readAny && next.size === indexedFiles.size) return false;
    for (const [key, live] of buildIndex(next)) {
      const previous = archives.get(key);
      if (mergeSessions(previous, live) !== previous) {
        archives.set(key, await saveArchive(archiveRoot, live, mergeSessions));
      }
    }
    indexedFiles = next;
    sessions = new Map(archives);
    const updated = JSON.stringify(snapshot());
    const changed = updated !== comparison;
    comparison = updated;
    return changed;
  }

  function scan() {
    if (!currentScan) currentScan = refresh().finally(() => { currentScan = undefined; });
    return currentScan;
  }

  function watch(onChange) {
    let debounce;
    let stopped = false;
    let refreshing = false;
    const watchers = [];
    const refreshSoon = () => {
      if (stopped) return;
      clearTimeout(debounce);
      debounce = setTimeout(refreshNow, 120);
    };
    const refreshNow = () => {
      if (stopped || refreshing) return;
      refreshing = true;
      scan().then((changed) => {
        if (changed && !stopped) onChange();
      }).catch(() => { /* The periodic size check retries failed scans. */ })
        .finally(() => { refreshing = false; });
    };

    for (const root of new Set(adapters.flatMap((adapter) => adapter.roots()))) {
      try {
        const watcher = fs.watch(root, { recursive: true }, refreshSoon);
        watcher.on('error', () => watcher.close());
        watchers.push(watcher);
      } catch {
        // Polling also covers unsupported recursive watches and roots created later.
      }
    }
    const poll = setInterval(refreshNow, 3000);
    return () => {
      stopped = true;
      clearTimeout(debounce);
      clearInterval(poll);
      for (const watcher of watchers) watcher.close();
    };
  }

  async function readSession(agent, id, cwd, transcriptPath) {
    const adapter = adapters.find((adapter) => adapter.id === agent);
    if (!adapter || typeof id !== 'string' || !id) return undefined;
    const checked = new Set();

    async function read(file) {
      if (!file || checked.has(file)) return undefined;
      if (adapter.matchesSessionFile && !adapter.matchesSessionFile(file, id)) return undefined;
      checked.add(file);
      try {
        const stat = await fs.promises.lstat(file);
        if (!stat.isFile()) return undefined;
        const parsed = await adapter.parseFile(file, 0, { endOffset: stat.size });
        if (parsed.session.id === id && parsed.session.candidates.length) return materialize(adapter, [parsed.session]);
      } catch (error) {
        if (!quietFileError(error)) throw error;
      }
      return undefined;
    }

    for (const root of adapter.roots()) {
      const explicit = await confinedFile(adapter, root, transcriptPath);
      const inferred = explicit ? undefined : await confinedFile(adapter, root, adapter.sessionFile?.(root, id, cwd));
      const direct = await read(explicit ?? inferred);
      if (direct) return direct;
      for await (const file of findFiles(adapter, root)) {
        const session = await read(file);
        if (session) return session;
      }
    }
    return sessions.get(sessionKey(agent, id));
  }

  return {
    scan,
    list: () => snapshot().map(({ versions, ...session }) => ({ ...session, versionCount: versions.length })),
    get: (agent, id) => sessions.get(sessionKey(agent, id)),
    readSession,
    watch,
    snapshot,
  };
}

module.exports = { createStore };
