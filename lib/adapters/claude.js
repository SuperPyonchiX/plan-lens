const os = require('node:os');
const path = require('node:path');
const { readJsonLines } = require('../jsonl');

function roots() {
  return [path.join(os.homedir(), '.claude', 'projects')];
}

function acceptsFile(file, root) {
  const segments = path.relative(root, file).split(path.sep);
  return segments.length === 2 && segments[0] !== 'subagents' && segments[1].endsWith('.jsonl');
}

function shouldDescend(directory, root) {
  const segments = path.relative(root, directory).split(path.sep);
  return segments.length === 1 && segments[0] !== 'subagents';
}

function matchesSessionFile(file, id) {
  return path.basename(file, '.jsonl') === id;
}

function sessionFile(root, id, cwd) {
  if (typeof cwd !== 'string' || !cwd || path.basename(id) !== id) return undefined;
  return path.join(root, cwd.replace(/[^a-z0-9-]/gi, '-'), `${id}.jsonl`);
}

function isPlanFile(file) {
  if (typeof file !== 'string') return false;
  const segments = path.posix.normalize(file.replace(/\\/g, '/')).toLowerCase().split('/');
  const claude = segments.indexOf('.claude');
  const plans = segments.indexOf('plans', claude + 1);
  return claude >= 0 && plans > claude && plans < segments.length - 1 && segments.at(-1).endsWith('.md');
}

function resultStatus(block) {
  if (!block) return undefined;
  const content = Array.isArray(block.content)
    ? block.content.map((part) => part?.text).filter((part) => typeof part === 'string').join('\n')
    : block.content;
  if (typeof content !== 'string') return undefined;
  if (/\buser (?:has )?(?:rejected|denied|declined|does not approve|did not approve)\b/i.test(content)) {
    return 'rejected';
  }
  if (!block.is_error && /\buser (?:has )?approved\b/i.test(content)) return 'approved';
  return undefined;
}

async function parseFile(file, fromOffset = 0, options = {}) {
  const { previous } = options;
  const metadata = { ...previous?.metadata };
  const candidates = previous?.candidates.slice() || [];
  let pending = previous?.pending || [];

  function consume(record, line) {
    const blocks = Array.isArray(record?.message?.content) ? record.message.content : [];
    for (const { index, toolId } of pending) {
      const result = blocks.find((block) => block?.type === 'tool_result' && block.tool_use_id === toolId);
      const status = resultStatus(result);
      if (status) candidates[index] = { ...candidates[index], status };
    }
    pending = [];

    if (!record || (metadata.id && record.sessionId && metadata.id !== record.sessionId)) return false;
    metadata.id ||= record.sessionId;
    metadata.cwd ||= record.cwd;
    if (record.gitBranch !== undefined) metadata.gitBranch = record.gitBranch;
    metadata.startedAt ||= record.timestamp;
    const append = (text, status) => candidates.push({ timestamp: record.timestamp ?? null, status, text, source: { path: file, line } });

    const result = record.toolUseResult;
    if ((result?.type === 'create' || result?.type === 'update') && isPlanFile(result.filePath) && typeof result.content === 'string') {
      append(result.content, 'draft');
    }
    for (const block of blocks) {
      if (block?.type !== 'tool_use' || block.name !== 'ExitPlanMode' || typeof block.input?.plan !== 'string') continue;
      const index = append(block.input.plan, 'submitted') - 1;
      if (block.id) pending.push({ index, toolId: block.id });
    }
    return options.firstPlan && candidates.length > 0;
  }

  const cursor = await readJsonLines(file, fromOffset, previous?.cursor, options, consume);
  return {
    cursor,
    metadata,
    candidates,
    pending,
    session: { ...metadata, id: metadata.id || path.basename(file, '.jsonl'), candidates },
  };
}

module.exports = { id: 'claude', roots, acceptsFile, shouldDescend, matchesSessionFile, sessionFile, parseFile };
