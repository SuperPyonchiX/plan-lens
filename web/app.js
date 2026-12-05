'use strict';

const tree = document.querySelector('#session-tree');
const connection = document.querySelector('#connection');
const notice = document.querySelector('#notice');
const documentView = document.querySelector('#document');
const planTitle = document.querySelector('#plan-title');
const planMeta = document.querySelector('#plan-meta');
const content = document.querySelector('#plan-content');
const tabs = [...document.querySelectorAll('[role="tab"]')];
const diagramViewer = document.querySelector('#diagram-viewer');
const diagramViewport = document.querySelector('#diagram-viewport');
const diagramCanvas = document.querySelector('#diagram-canvas');
const agentNames = { claude: 'Claude', codex: 'Codex' };
const statusNames = { draft: '下書き', submitted: '提出', approved: '承認', rejected: '拒否', plan: '計画' };
const dates = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });
const inlineParser = new marked.Parser();
const textRenderer = new marked.TextRenderer();
let currentRoute = null;
let currentSession = null;
let currentVersion = null;
let activeView = 'diagrams';
let requestNumber = 0;
let diagramNumber = 0;
let enlargedDiagram = null;

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  suppressErrorRendering: true,
  htmlLabels: false,
  // 枠（subgraph）の見出しも SVG の text で描かせる。HTML ラベルだと foreignObject になり DOMPurify で消える
  flowchart: { htmlLabels: false },
  theme: 'base',
  themeVariables: {
    fontFamily: 'inherit',
    primaryColor: '#edf5f8',
    primaryBorderColor: '#8ba4b5',
    primaryTextColor: '#25364a',
    lineColor: '#51677c',
    secondaryColor: '#f8f0f6',
  },
});

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function formatDate(value) {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? '時刻不明' : dates.format(timestamp);
}

function sessionHash(agent, id, version) {
  const base = '#/' + encodeURIComponent(agent) + '/' + encodeURIComponent(id);
  return version === undefined ? base : base + '/' + version;
}

function routeFromHash() {
  if (!location.hash) return null;
  const match = location.hash.match(/^#\/([^/]+)\/([^/]+)(?:\/([1-9]\d*))?$/);
  if (!match) return { invalid: true };
  try {
    return { agent: decodeURIComponent(match[1]), id: decodeURIComponent(match[2]), n: match[3] && Number(match[3]) };
  } catch {
    return { invalid: true };
  }
}

function sameSession(first, second) {
  return first && second && first.agent === second.agent && first.id === second.id;
}

async function getJson(path) {
  const response = await fetch(path);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function badge(agent) {
  return element('span', 'agent agent-' + agent, agentNames[agent] || agent);
}

function renderTree(sessions) {
  const focusedLink = tree.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
  const scrollTop = tree.scrollTop;
  tree.replaceChildren();
  if (!sessions.length) {
    tree.append(element('p', 'tree-empty', '計画が見つかりません。'));
    return;
  }
  const projects = new Map();
  for (const session of sessions) {
    const cwd = session.cwd || '';
    if (!projects.has(cwd)) projects.set(cwd, []);
    projects.get(cwd).push(session);
  }
  for (const [cwd, projectSessions] of projects) {
    const project = element('section', 'project');
    const projectHeading = element('h2', 'project-heading', cwd.split(/[\\/]/).filter(Boolean).at(-1) || '作業フォルダ不明');
    const branches = [...new Set(projectSessions.map(session => session.gitBranch).filter(Boolean))];
    projectHeading.title = [cwd, ...branches].filter(Boolean).join('\n');
    project.append(projectHeading);
    for (const session of projectSessions) {
      const active = sameSession(session, currentRoute);
      const item = element('div', 'session' + (active ? ' session-active' : ''));
      const link = element('a', 'session-link');
      link.href = sessionHash(session.agent, session.id);
      link.title = [cwd, session.gitBranch].filter(Boolean).join('\n');
      const line = element('span', 'session-meta');
      line.append(badge(session.agent), element('span', null, formatDate(session.startedAt)));
      link.append(line, element('span', 'session-title', session.title || session.id));
      item.append(link);

      if (active && currentSession) {
        const versions = element('ol', 'versions');
        for (const version of [...currentSession.versions].reverse()) {
          const entry = element('li');
          const versionLink = element('a', 'version-link');
          versionLink.href = sessionHash(session.agent, session.id, version.n);
          if (currentVersion?.n === version.n) versionLink.setAttribute('aria-current', 'page');
          versionLink.append(
            element('strong', null, 'v' + version.n),
            element('span', null, statusNames[version.status] || version.status),
            element('time', null, formatDate(version.timestamp)),
          );
          entry.append(versionLink);
          versions.append(entry);
        }
        item.append(versions);
      }
      project.append(item);
    }
    tree.append(project);
  }
  tree.scrollTop = scrollTop;
  if (focusedLink) {
    const link = [...tree.querySelectorAll('a')].find(anchor => anchor.getAttribute('href') === focusedLink);
    link?.focus({ preventScroll: true });
  }
}

function showNotice(message) {
  notice.textContent = message;
  notice.hidden = false;
  documentView.hidden = true;
}

async function refresh(followLatest = false) {
  const request = ++requestNumber;
  const previousLatest = currentSession?.versions.at(-1)?.n;
  const route = routeFromHash();
  try {
    const sessions = (await getJson('/api/sessions') || [])
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const target = route || sessions[0];
    const session = target && !target.invalid
      ? await getJson('/api/session/' + encodeURIComponent(target.agent) + '/' + encodeURIComponent(target.id))
      : null;
    if (request !== requestNumber) return;

    const latest = session?.versions.at(-1);
    const wasFollowing = followLatest && sameSession(target, currentRoute)
      && target.n === currentVersion?.n && target.n === previousLatest;
    const version = target?.n && !wasFollowing
      ? session?.versions.find(candidate => candidate.n === target.n)
      : latest;
    const oldPredecessor = currentSession?.versions.find(candidate => candidate.n === currentVersion?.n - 1);
    const newPredecessor = session?.versions.find(candidate => candidate.n === version?.n - 1);
    const contentChanged = !sameSession(session, currentSession)
      || currentVersion?.n !== version?.n
      || currentVersion?.text !== version?.text
      || currentVersion?.source?.path !== version?.source?.path
      || currentVersion?.source?.line !== version?.source?.line
      || oldPredecessor?.text !== newPredecessor?.text;
    currentRoute = target;
    currentSession = session;
    currentVersion = version;
    renderTree(sessions);
    if (!version) {
      if (target?.invalid) showNotice('計画の URL を確認してください。');
      else if (session) showNotice('指定された版が見つかりません。');
      else if (target) showNotice('指定されたセッションの計画を待っています。');
      else showNotice('エージェントのログに計画が記録されると、ここに表示されます。');
      return;
    }

    const canonicalHash = sessionHash(session.agent, session.id, version.n);
    if (location.hash !== canonicalHash) history.replaceState(null, '', canonicalHash);
    notice.hidden = true;
    documentView.hidden = false;
    renderHeader(latest);
    if (contentChanged || !content.hasChildNodes()) renderContent();
  } catch {
    if (request === requestNumber) showNotice('計画を読み込めませんでした。ページを再読み込みしてください。');
  }
}

function renderHeader(latest) {
  planTitle.textContent = currentSession.title || currentSession.id;
  planMeta.replaceChildren(
    badge(currentSession.agent),
    element('strong', null, 'v' + currentVersion.n),
    element('span', null, statusNames[currentVersion.status] || currentVersion.status),
    element('time', null, formatDate(currentVersion.timestamp)),
  );
  if (currentVersion.n !== latest.n) {
    const next = element('a', 'new-version', '新しい版あり');
    next.href = sessionHash(currentSession.agent, currentSession.id, latest.n);
    planMeta.append(next);
  }
}

function setView(view) {
  if (activeView === view) return;
  activeView = view;
  for (const tab of tabs) {
    const active = tab.dataset.view === view;
    tab.setAttribute('aria-selected', active);
    tab.tabIndex = active ? 0 : -1;
    if (active) content.setAttribute('aria-labelledby', tab.id);
  }
  renderContent();
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => setView(tab.dataset.view));
  tab.addEventListener('keydown', event => {
    let target;
    if (event.key === 'ArrowRight') target = tabs[(index + 1) % tabs.length];
    if (event.key === 'ArrowLeft') target = tabs[(index + tabs.length - 1) % tabs.length];
    if (event.key === 'Home') target = tabs[0];
    if (event.key === 'End') target = tabs.at(-1);
    if (!target) return;
    event.preventDefault();
    target.focus();
    setView(target.dataset.view);
  });
}

function isMermaid(token) {
  return token.type === 'code' && token.lang?.trim().split(/\s+/, 1)[0].toLowerCase() === 'mermaid';
}

function hasFileShape(value) {
  return !/[:/]\/\//.test(value)
    && !/[<>|]/.test(value)
    && (/[/\\]/.test(value) || /\.[\w-]+(?::\d+)?$/.test(value));
}

function inlineText(token) {
  return token.tokens ? inlineParser.parseInline(token.tokens, textRenderer) : token.text;
}

function extractDiagrams(text) {
  const written = [];
  const headings = [];
  const steps = [];
  const files = new Map();
  let heading = null;
  let listCount = 0;
  marked.walkTokens(marked.lexer(text), token => {
    if (isMermaid(token)) written.push(token.text);
    if (token.type === 'heading') {
      heading = { text: inlineText(token), depth: token.depth };
      headings.push(heading);
    }
    if (token.type === 'list') {
      // リストごとに番号を振り、そのリストが属する見出しを覚える（別のリストどうしは図でつながない）
      const list = listCount++;
      token.items.forEach(item => { item.isOrderedStep = token.ordered; item.list = list; item.section = heading; });
    }
    if (token.type === 'list_item' && (token.isOrderedStep || token.task)) {
      const number = token.isOrderedStep ? token.raw.match(/^\s*(\d+[.)])/)?.[1] : '';
      const check = token.task ? (token.checked ? '[x]' : '[ ]') : '';
      const first = token.tokens.find(part => part.type === 'text' || part.type === 'paragraph');
      steps.push({
        text: [number, check, first && inlineText(first)].filter(Boolean).join(' '),
        list: token.list,
        section: token.section,
      });
    }
    if (token.type === 'codespan' && hasFileShape(token.text)) {
      if (!files.has(token.text)) files.set(token.text, new Set());
      files.get(token.text).add(heading?.text || '見出しなし');
    }
  });
  return { written, headings, steps, files };
}

function graphLabel(label, limit) {
  const segments = Array.from(graphemes.segment(label.replace(/\s+/g, ' ')), entry => entry.segment);
  const text = segments.length > limit ? segments.slice(0, limit - 1).join('') + '…' : segments.join('');
  return '"' + text.replace(/[&"'#<>{}\\%|`]/g, character => '#' + character.charCodeAt(0) + ';') + '"';
}

function graphNode(index, label, limit) {
  return 'n' + index + '[' + graphLabel(label, limit) + ']';
}

function headingsGraph(headings) {
  const lines = ['flowchart TD'];
  const ancestors = [];
  for (const [index, heading] of headings.entries()) {
    const id = 'n' + index;
    while (ancestors.length && ancestors.at(-1).depth >= heading.depth) ancestors.pop();
    lines.push(graphNode(index, heading.text, 40));
    if (ancestors.length) lines.push(ancestors.at(-1).id + ' --> ' + id);
    ancestors.push({ id, depth: heading.depth });
  }
  return lines.join('\n');
}

// 見出しごとに枠を作り、同じリストの中の項目だけを記載順に矢印でつなぐ。
// 入れ子のリストは別のリストとして扱う（親の項目 2 と 3 の間に入れ子の項目があっても 2 → 3 はつなぐ）。
function stepsGraph(steps) {
  const lines = ['flowchart TD'];
  const sections = [];
  for (const [index, step] of steps.entries()) {
    let group = sections.at(-1);
    if (!group || group.section !== step.section) sections.push(group = { section: step.section, items: [] });
    group.items.push(index);
  }
  const lastInList = new Map();
  for (const [number, { section, items }] of sections.entries()) {
    lines.push('subgraph s' + number + '[' + graphLabel(section?.text || '見出しなし', 40) + ']');
    lines.push('  direction TB');
    for (const index of items) {
      lines.push('  ' + graphNode(index, steps[index].text, 60));
      const previous = lastInList.get(steps[index].list);
      if (previous !== undefined) lines.push('  n' + previous + ' --> n' + index);
      lastInList.set(steps[index].list, index);
    }
    lines.push('end');
  }
  // 見えない線で枠を文書の順に縦へ並べる（つながりの意味は持たない）
  for (let number = 1; number < sections.length; number++) lines.push('s' + (number - 1) + ' ~~~ s' + number);
  return lines.join('\n');
}

function sanitizedDefinition(definition) {
  return definition.replace(/^\s*---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
    .replace(/%%\{[\s\S]*?\}%%/g, '');
}

function restoreGraphLabels(svg, labels) {
  for (const label of svg.querySelectorAll('text')) {
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      text.nodeValue = text.nodeValue.replace(/&#(\d{1,3});/g, (_, code) => String.fromCharCode(Number(code)));
    }
  }
  for (const node of svg.querySelectorAll('g.node[id]')) {
    const match = /(?:^|-)flowchart-n(\d+)-\d+$/.exec(node.id);
    if (!match) continue;
    const label = labels[Number(match[1])];
    const title = document.createElementNS(node.namespaceURI, 'title');
    title.textContent = label;
    node.setAttribute('title', label);
    node.prepend(title);
  }
}

function showDiagram(svg, button) {
  const placeholder = element('div', 'diagram-placeholder');
  const bounds = svg.getBoundingClientRect();
  placeholder.style.height = bounds.height + 'px';
  svg.replaceWith(placeholder);
  diagramCanvas.append(svg);
  const viewBox = svg.viewBox.baseVal;
  const width = viewBox.width || bounds.width || 1;
  const height = viewBox.height || bounds.height || 1;
  diagramCanvas.style.setProperty('--diagram-width', width + 'px');
  diagramCanvas.style.setProperty('--diagram-ratio', width / height);
  enlargedDiagram = { svg, button, placeholder, scale: 1, x: 0, y: 0, drag: null };
  updateDiagramTransform();
  diagramViewer.showModal();
}

function updateDiagramTransform() {
  const { x, y, scale } = enlargedDiagram;
  diagramCanvas.style.transform = 'translate(' + x + 'px, ' + y + 'px) scale(' + scale + ')';
}

function zoomDiagram(factor, x = 0, y = 0) {
  const diagram = enlargedDiagram;
  const scale = Math.min(12, Math.max(0.25, diagram.scale * factor));
  const ratio = scale / diagram.scale;
  diagram.x = x + (diagram.x - x) * ratio;
  diagram.y = y + (diagram.y - y) * ratio;
  diagram.scale = scale;
  updateDiagramTransform();
}

function closeDiagram() {
  const { svg, button, placeholder } = enlargedDiagram;
  placeholder.replaceWith(svg);
  diagramViewport.classList.remove('dragging');
  enlargedDiagram = null;
  diagramViewer.close();
  const focusTarget = button.isConnected ? button : tabs.find(tab => tab.dataset.view === activeView);
  focusTarget?.focus({ preventScroll: true });
}

diagramViewer.querySelector('#diagram-close').addEventListener('click', closeDiagram);
diagramViewer.querySelector('#diagram-zoom-in').addEventListener('click', () => zoomDiagram(1.25));
diagramViewer.querySelector('#diagram-zoom-out').addEventListener('click', () => zoomDiagram(0.8));
diagramViewer.addEventListener('cancel', event => {
  event.preventDefault();
  closeDiagram();
});
diagramViewport.addEventListener('wheel', event => {
  event.preventDefault();
  const bounds = diagramViewport.getBoundingClientRect();
  const x = event.clientX - bounds.left - bounds.width / 2;
  const y = event.clientY - bounds.top - bounds.height / 2;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
  zoomDiagram(Math.exp(-event.deltaY * unit * 0.002), x, y);
}, { passive: false });
diagramViewport.addEventListener('pointerdown', event => {
  if (event.button !== 0 || enlargedDiagram.drag) return;
  enlargedDiagram.drag = {
    id: event.pointerId,
    x: event.clientX - enlargedDiagram.x,
    y: event.clientY - enlargedDiagram.y,
  };
  diagramViewport.setPointerCapture(event.pointerId);
  diagramViewport.classList.add('dragging');
});
diagramViewport.addEventListener('pointermove', event => {
  const diagram = enlargedDiagram;
  if (diagram?.drag?.id !== event.pointerId) return;
  diagram.x = event.clientX - diagram.drag.x;
  diagram.y = event.clientY - diagram.drag.y;
  updateDiagramTransform();
});
diagramViewport.addEventListener('lostpointercapture', event => {
  if (enlargedDiagram?.drag?.id !== event.pointerId) return;
  enlargedDiagram.drag = null;
  diagramViewport.classList.remove('dragging');
});
diagramViewport.addEventListener('keydown', event => {
  const offset = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] }[event.key];
  if (!offset) return;
  event.preventDefault();
  enlargedDiagram.x += offset[0];
  enlargedDiagram.y += offset[1];
  updateDiagramTransform();
});

function mountDiagram(node, svg) {
  const button = element('button', 'diagram-button', '拡大');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', () => showDiagram(svg, button));
  const toolbar = element('div', 'diagram-toolbar');
  toolbar.append(button);
  node.replaceChildren(toolbar, svg);
}

async function drawGraphs(graphs) {
  for (const { node, definition, labels } of graphs) {
    if (!node.isConnected) continue;
    try {
      const { svg } = await mermaid.render('plan-diagram-' + ++diagramNumber, sanitizedDefinition(definition));
      if (!node.isConnected) continue;
      const safeSvg = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['foreignObject', 'image'],
        FORBID_ATTR: ['href', 'xlink:href', 'src'],
        RETURN_DOM_FRAGMENT: true,
      });
      const graphic = safeSvg.querySelector('svg');
      if (!graphic) throw new Error('Mermaid did not return an SVG');
      if (labels) restoreGraphLabels(graphic, labels);
      mountDiagram(node, graphic);
    } catch {
      if (!node.isConnected) continue;
      node.replaceChildren(element('p', 'diagram-note', 'この Mermaid 図は描画できません。'), element('pre', null, definition));
    }
  }
}

function diagramSlot(parent, definition, graphs, labels) {
  const node = element('div', 'diagram-slot');
  node.append(element('p', 'diagram-note', '図を描画しています…'));
  parent.append(node);
  graphs.push({ node, definition, labels });
}

function diagramSection(title, source) {
  const section = element('section', 'diagram-section');
  const header = element('header', 'diagram-heading');
  header.append(element('h2', null, title), element('span', 'provenance', source));
  section.append(header);
  content.append(section);
  return section;
}

function filesTable(files) {
  const table = element('table', 'file-table');
  table.createTHead().append(element('tr'));
  for (const title of ['ファイル', '出現した見出し']) {
    const header = element('th', null, title);
    header.scope = 'col';
    table.tHead.rows[0].append(header);
  }
  const body = table.createTBody();
  for (const [file, headings] of files) {
    const row = body.insertRow();
    row.insertCell().append(element('code', null, file));
    const headingCell = row.insertCell();
    for (const heading of headings) headingCell.append(element('div', null, heading));
  }
  return table;
}

function renderDiagrams(text) {
  const data = extractDiagrams(text);
  const graphs = [];
  const written = diagramSection('計画に書かれた図', '本文の Mermaid');
  if (data.written.length) {
    for (const definition of data.written) diagramSlot(written, definition, graphs);
  } else {
    written.append(element('p', 'diagram-note', '計画に図はありません'));
  }
  const headings = diagramSection('構成（見出しの階層）', '本文の見出しから抽出');
  if (data.headings.length) {
    diagramSlot(headings, headingsGraph(data.headings), graphs, data.headings.map(heading => heading.text));
  }
  else headings.append(element('p', 'diagram-note', '見出しがありません'));
  const steps = diagramSection('手順（記載順）', '本文の番号付きリスト・チェックリストから抽出');
  steps.append(element('p', 'diagram-note', '記載順であり依存関係ではない。枠は見出し、矢印は同じリストの中の順番'));
  if (data.steps.length) diagramSlot(steps, stepsGraph(data.steps), graphs, data.steps.map(step => step.text));
  else steps.append(element('p', 'diagram-note', '番号付きリスト・チェックリストがありません'));
  const files = diagramSection('言及されたファイル', '本文のインラインコードから抽出');
  if (data.files.size) files.append(filesTable(data.files));
  else files.append(element('p', 'diagram-note', 'ファイルパスの記載がありません'));
  void drawGraphs(graphs);
}

function renderMarkdown(text) {
  const definitions = [];
  const parser = new marked.Marked({
    renderer: {
      code(token) {
        if (!isMermaid(token)) return false;
        return '<div class="diagram-slot" data-diagram="' + (definitions.push(token.text) - 1) + '"></div>';
      },
    },
  });
  const article = element('article', 'markdown');
  article.append(DOMPurify.sanitize(parser.parse(text), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'img', 'picture', 'video', 'audio', 'source', 'iframe', 'object', 'embed', 'form'],
    FORBID_ATTR: ['id', 'name', 'style', 'href', 'src', 'srcset', 'poster', 'ping', 'action', 'formaction'],
    RETURN_DOM_FRAGMENT: true,
  }));
  for (const input of article.querySelectorAll('input')) {
    if (input.type === 'checkbox') input.disabled = true;
    else input.remove();
  }
  content.append(article);
  const graphs = [];
  for (const node of article.querySelectorAll('div.diagram-slot[data-diagram]')) {
    const definition = definitions[node.dataset.diagram];
    if (typeof definition !== 'string') continue;
    node.append(element('p', 'diagram-note', '図を描画しています…'));
    graphs.push({ node, definition });
  }
  void drawGraphs(graphs);
}

function renderSource(version) {
  const source = element('p', 'source-location');
  source.append(element('span', 'provenance', '出所'), element('code', null, version.source.path + ':' + version.source.line));
  content.append(source, element('pre', 'source-text', version.text));
}

function renderDiff(version) {
  const previous = currentSession.versions.find(candidate => candidate.n === version.n - 1);
  if (!previous) {
    content.append(element('p', 'diagram-note', '比較できる直前の版がありません。'));
    return;
  }
  content.append(element('p', 'diff-caption', 'v' + previous.n + ' → v' + version.n));
  const diff = element('pre', 'diff');
  for (const change of Diff.diffLines(previous.text, version.text)) {
    const lines = change.value.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    const mark = change.added ? '+' : change.removed ? '−' : ' ';
    for (const line of lines) {
      const type = change.added ? ' added' : change.removed ? ' removed' : '';
      diff.append(element('span', 'diff-line' + type, mark + '  ' + line + '\n'));
    }
  }
  content.append(diff);
}

function renderContent() {
  content.replaceChildren();
  if (!currentVersion) return;
  if (activeView === 'diagrams') renderDiagrams(currentVersion.text);
  if (activeView === 'markdown') renderMarkdown(currentVersion.text);
  if (activeView === 'source') renderSource(currentVersion);
  if (activeView === 'diff') renderDiff(currentVersion);
}

function setConnection(isOpen) {
  connection.classList.toggle('connected', isOpen);
  const label = isOpen ? '更新通知に接続済み' : '更新通知に再接続中';
  connection.title = label;
  connection.setAttribute('aria-label', label);
}

window.addEventListener('hashchange', () => { void refresh(); });
const updates = new EventSource('/events');
updates.addEventListener('open', () => { setConnection(true); void refresh(true); });
updates.addEventListener('message', () => { void refresh(true); });
updates.addEventListener('error', () => setConnection(false));
void refresh();
