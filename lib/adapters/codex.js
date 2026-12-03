const os = require('node:os');
const path = require('node:path');
const { readJsonLines } = require('../jsonl');

function roots() {
  const home = path.join(os.homedir(), '.codex');
  return [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
}

function acceptsFile(file, root) {
  const name = path.basename(file);
  return name.endsWith('.jsonl') && (path.basename(root) === 'archived_sessions' || name.startsWith('rollout-'));
}

function matchesSessionFile(file, id) {
  const name = path.basename(file, '.jsonl');
  return name === id || name.endsWith(`-${id}`);
}

function fileSessionId(file) {
  const name = path.basename(file, '.jsonl');
  return name.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0] || name.replace(/^rollout-/, '');
}

function assistantText(payload) {
  if (typeof payload.content === 'string') return payload.content;
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .filter((block) => block?.type === 'output_text' || block?.type === 'text')
    .map((block) => typeof block.text === 'string' ? block.text : '')
    .join('');
}

function preferPlanItems(candidates) {
  const itemTurns = new Set();
  const itemContexts = new Set();
  for (const candidate of candidates) {
    if (!candidate.item) continue;
    if (candidate.turnId) itemTurns.add(candidate.turnId);
    if (candidate.context) itemContexts.add(candidate.context);
  }
  return candidates
    .filter((candidate) => candidate.item || (candidate.turnId
      ? !itemTurns.has(candidate.turnId)
      : !itemContexts.has(candidate.context)))
    .map(({ item, context, source, ...version }) => ({
      ...version,
      source: { ...source, kind: item ? 'plan-item' : 'proposed-plan' },
    }));
}

async function parseFile(file, fromOffset = 0, options = {}) {
  const { previous } = options;
  const metadata = { ...previous?.metadata };
  const candidates = previous?.candidates.slice() || [];
  let turnId = previous?.turnId;
  let mode = previous?.mode;
  let context = previous?.context || 0;

  function consume(record, line) {
    const payload = record?.payload;
    if (!payload || typeof payload !== 'object') return false;

    if (record.type === 'session_meta') {
      metadata.id ||= payload.id;
      metadata.cwd ||= payload.cwd;
      metadata.gitBranch ??= payload.git?.branch;
      metadata.startedAt ||= payload.timestamp || record.timestamp;
    } else if (record.type === 'turn_context') {
      context++;
      turnId = payload.turn_id ?? turnId;
      mode = payload.collaboration_mode?.mode;
    } else if (record.type === 'event_msg' && payload.type === 'task_started') {
      turnId = payload.turn_id;
      mode = undefined;
      context++;
    }

    const eventTurnId = payload.turn_id ?? turnId;
    const inCurrentTurn = !turnId || eventTurnId === turnId;
    const append = (text, item) => candidates.push({
      timestamp: record.timestamp ?? null,
      status: 'plan',
      text,
      source: { path: file, line },
      turnId: eventTurnId,
      mode: inCurrentTurn ? mode : undefined,
      item,
      context: inCurrentTurn && context ? `${file}\0${context}` : undefined,
    });

    if (record.type === 'event_msg' && payload.type === 'item_completed' && payload.item?.type === 'Plan'
      && typeof payload.item.text === 'string') {
      append(payload.item.text, true);
    } else if (record.type === 'response_item' && payload.role === 'assistant') {
      for (const match of assistantText(payload).matchAll(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/g)) {
        append(match[1], false);
      }
    }
    return options.firstPlan && candidates.length > 0;
  }

  const cursor = await readJsonLines(file, fromOffset, previous?.cursor, options, consume);
  return {
    cursor,
    metadata,
    candidates,
    turnId,
    mode,
    context,
    session: { ...metadata, id: metadata.id || fileSessionId(file), candidates },
  };
}

module.exports = { id: 'codex', roots, acceptsFile, matchesSessionFile, parseFile, resolveCandidates: preferPlanItems };
