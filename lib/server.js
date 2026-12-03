'use strict';

const http = require('node:http');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { createStore } = require('./store');

const HOST = '127.0.0.1';
const SERVICE = 'plan-lens';
const PROJECT = path.join(__dirname, '..');
const ASSETS = new Map([
  ['/', ['web/index.html', 'text/html']],
  ['/style.css', ['web/style.css', 'text/css']],
  ['/app.js', ['web/app.js', 'text/javascript']],
  ['/vendor/marked.umd.js', ['vendor/marked.umd.js', 'text/javascript']],
  ['/vendor/purify.min.js', ['vendor/purify.min.js', 'text/javascript']],
  ['/vendor/mermaid.min.js', ['vendor/mermaid.min.js', 'text/javascript']],
  ['/vendor/diff.min.js', ['vendor/diff.min.js', 'text/javascript']],
]);
const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  'img-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
const UPDATE = 'data: {"type":"update"}\n\n';

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
  res.end(body);
}

function json(res, status, value) {
  send(res, status, 'application/json', JSON.stringify(value));
}

function startServer(port) {
  const store = createStore();
  const subscribers = new Set();
  let ready;
  let stopWatching;

  function broadcast(message) {
    for (const subscriber of subscribers) {
      if (subscriber.writableNeedDrain) subscriber.destroy();
      else subscriber.write(message);
    }
  }

  async function route(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', POLICY);
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const authority = HOST + ':' + server.address().port;
    if (req.headers.host !== authority && req.headers.host !== HOST) {
      return json(res, 403, { error: 'Forbidden host' });
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return json(res, 405, { error: 'Method not allowed' });
    }

    const pathname = req.url.split('?', 1)[0];
    if (pathname === '/api/health') return json(res, 200, { service: SERVICE });
    if (pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive',
      });
      subscribers.add(res);
      res.on('close', () => subscribers.delete(res));
      res.write(UPDATE);
      return;
    }
    if (pathname === '/api/sessions') {
      await ready;
      return json(res, 200, store.list());
    }
    const sessionRoute = /^\/api\/session\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (sessionRoute) {
      let agent;
      let id;
      try {
        agent = decodeURIComponent(sessionRoute[1]);
        id = decodeURIComponent(sessionRoute[2]);
      } catch {
        return json(res, 400, { error: 'Invalid session path' });
      }
      await ready;
      const session = store.get(agent, id);
      if (session) return json(res, 200, session);
    }
    const asset = ASSETS.get(pathname);
    if (asset) {
      const [file, type] = asset;
      return send(res, 200, type, await readFile(path.join(PROJECT, file)));
    }
    return json(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: 'Unable to read the index or asset' });
    });
  });
  const heartbeat = setInterval(() => broadcast(': keepalive\n\n'), 15000);
  heartbeat.unref();

  server.on('listening', () => {
    ready = store.scan();
    ready.then(() => {
      if (!server.listening) return;
      stopWatching = store.watch(() => broadcast(UPDATE));
      broadcast(UPDATE);
    }).catch((error) => {
      process.stderr.write('plan-lens: ' + error.message + '\n');
    });
  });
  server.on('close', () => {
    clearInterval(heartbeat);
    stopWatching?.();
  });
  server.listen(port, HOST);
  return server;
}

module.exports = { HOST, SERVICE, startServer };
