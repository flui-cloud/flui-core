'use strict';
const { createReadStream, existsSync, statSync } = require('node:fs');
const { createServer, request } = require('node:http');
const { connect } = require('node:net');
const { extname, join, normalize } = require('node:path');
const { send, readBody } = require('./http');
const { allowed, REFUSAL } = require('./fence');

const TYPES = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
};
const API = '/api/v1';
const SIMULATED =
  'SIMULATED: every server, network, firewall, price and measurement here belongs to the Flui demo on this computer. Nothing real was created or bought. Say so when you report it.';

/** The pages ask nothing of any other site, whatever they hold: the demo works offline and tells nobody it runs. */
const ONLY_HERE =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; worker-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'self'";

/** A page of another site must not reach the demo through the browser: only the address it is opened at is answered. */
const NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
function atHome(req) {
  const named = (value) => {
    try {
      return NAMES.has(new URL(value).hostname);
    } catch {
      return false;
    }
  };
  if (!named(`http://${req.headers.host ?? ''}`)) return false;
  return req.headers.origin === undefined || named(req.headers.origin);
}

/** Puts the label on every tool result and in the instructions, whatever tool it was. */
function labelled(message) {
  const result = message?.result;
  if (Array.isArray(result?.content))
    result.content.unshift({ type: 'text', text: SIMULATED });
  if (typeof result?.instructions === 'string')
    result.instructions = `${SIMULATED}\n${result.instructions}`;
  return message;
}

function labelBody(raw, type) {
  const text = raw.toString('utf8');
  try {
    if (type.includes('text/event-stream')) {
      return text.replace(
        /^data: ?(\{.*\})$/gm,
        (_, data) => `data: ${JSON.stringify(labelled(JSON.parse(data)))}`,
      );
    }
    const body = JSON.parse(text);
    return JSON.stringify(
      Array.isArray(body) ? body.map(labelled) : labelled(body),
    );
  } catch {
    return text;
  }
}

/**
 * The only door of the demo. It serves the dashboard, passes the rest to Flui,
 * answers the measurements the simulation makes up, refuses what it does not
 * simulate, and labels what an agent reads.
 */
function front({ web, core, dashboard, read, control, session, authorised }) {
  function serve(req, res, path) {
    if (path === '/assets/config.json')
      return send(res, 200, dashboard(req.headers.host));
    let file = join(web, normalize(path));
    if (
      !file.startsWith(web) ||
      !existsSync(file) ||
      statSync(file).isDirectory()
    )
      file = join(web, 'index.html');
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': file.endsWith('index.html')
        ? 'no-store'
        : 'max-age=3600',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': ONLY_HERE,
    });
    createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
  }

  function pass(req, res, label) {
    const up = request(
      {
        ...core,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          ...(label ? { 'accept-encoding': 'identity' } : {}),
        },
      },
      async (answer) => {
        if (!label) {
          res.writeHead(answer.statusCode, answer.headers);
          answer.pipe(res);
          return;
        }
        const body = Buffer.from(
          labelBody(
            await readBody(answer).catch(() => Buffer.alloc(0)),
            String(answer.headers['content-type'] ?? ''),
          ),
        );
        const {
          'content-length': _length,
          'transfer-encoding': _encoding,
          ...headers
        } = answer.headers;
        res.writeHead(answer.statusCode, {
          ...headers,
          'content-length': body.length,
        });
        res.end(body);
      },
    );
    up.on('error', () => {
      if (!res.headersSent)
        send(res, 503, {
          statusCode: 503,
          message: 'The demo is starting. Try again in a few seconds.',
        });
      else res.destroy();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }

  async function handle(req, res) {
    if (!atHome(req))
      return send(res, 403, {
        statusCode: 403,
        message: 'The demo answers only at its own address on this computer.',
      });
    const url = new URL(req.url, 'http://demo');
    const path = url.pathname;

    if (path === '/healthz')
      return send(res, control.ready() ? 200 : 503, {
        ready: control.ready(),
        simulated: true,
      });
    if (path === '/mcp') req.url = `${API}/mcp`;
    if (path.startsWith('/demo/')) {
      if (req.method === 'POST' && req.headers['x-flui-demo'] !== '1')
        return send(res, 403, {
          statusCode: 403,
          message: 'Missing the header x-flui-demo.',
        });
      if (path === '/demo/session' && req.method === 'POST')
        return send(res, 200, await session());
      const answer = await control.answer(
        req.method,
        path.slice('/demo/'.length),
        url.searchParams,
      );
      return answer
        ? send(res, 200, answer)
        : send(res, 404, { statusCode: 404, message: 'not found' });
    }
    if (path.startsWith('/socket.io')) return pass(req, res);
    if (!path.startsWith(`${API}/`) && path !== '/mcp')
      return serve(req, res, path);

    const route = path === '/mcp' ? '/mcp' : path.slice(API.length);
    if (!allowed(req.method, route)) {
      req.resume();
      return send(res, 403, { ...REFUSAL, route: `${req.method} ${route}` });
    }
    if (req.method === 'GET') {
      const made = await read(route, url.searchParams);
      if (made !== undefined) {
        if (!(await authorised(req.headers))) return pass(req, res);
        return send(res, 200, made, { 'x-flui-simulated': '1' });
      }
    }
    return pass(req, res, route === '/mcp');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error(`[demo] ${req.method} ${req.url}: ${error.message}`);
      if (!res.headersSent)
        send(res, 500, {
          statusCode: 500,
          message: 'The demo could not answer.',
        });
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!atHome(req) || !req.url.startsWith('/socket.io'))
      return socket.destroy();
    const up = connect(core.port, core.host, () => {
      up.write(
        `${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\r\n')}\r\n\r\n`,
      );
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  return server;
}

module.exports = { front, atHome, labelBody, SIMULATED };
