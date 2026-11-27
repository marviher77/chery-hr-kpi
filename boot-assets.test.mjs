import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createApp } from './server.mjs';

test('The HTTP server delivers the browser entry point and every imported module', async t => {
  const { server, close } = createApp({ demo: true });
  t.after(close);
  const origin = 'http://127.0.0.1:8765';

  function get(url) {
    const request = Object.assign(Readable.from([]), {
      url: url.pathname, method: 'GET', headers: { host: url.host },
    });
    return new Promise(resolve => server.emit('request', request, {
      headersSent: false,
      writeHead(status, headers) {
        this.headersSent = true;
        this.status = status;
        this.headers = new Headers(headers);
      },
      end(body) { resolve({ status: this.status, headers: this.headers, body: body.toString() }); },
    }));
  }

  const visited = new Set();
  async function checkModule(url) {
    assert.equal(url.origin, origin);
    if (visited.has(url.href)) return;
    visited.add(url.href);
    const response = await get(url);
    assert.equal(response.status, 200, url.pathname);
    assert.match(response.headers.get('content-type'), /^text\/javascript\b/, url.pathname);
    const imports = response.body.matchAll(/^\s*import\s+(?:[^'";]+?\s+from\s+)?['"]([^'"]+)['"]/gm);
    for (const [, specifier] of imports) await checkModule(new URL(specifier, url));
  }

  for (const path of ['/', '/password/activate/', '/password/reset-confirm/']) {
    const url = new URL(path, origin);
    const page = await get(url);
    assert.equal(page.status, 200);
    const entries = [...page.body.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)];
    assert.ok(entries.length, `${path} is missing its module entry point`);
    for (const [, entry] of entries) await checkModule(new URL(entry, url));
  }
  assert.ok([...visited].some(url => url.endsWith('/ui-en.js')));
  assert.ok([...visited].some(url => url.endsWith('/errors-en.js')));
});

test('The startup fallback replaces the loading message when modules fail or stall', () => {
  const startup = readFileSync(new URL('./public/startup.js', import.meta.url), 'utf8');
  for (const scenario of ['error', 'timeout', 'unsupported']) {
    const status = { textContent: 'Загрузка HR KPI…' };
    const help = { hidden: true };
    let moduleError, timedOut;
    const entry = { addEventListener(event, handler) { assert.equal(event, 'error'); moduleError = handler; } };
    if (scenario !== 'unsupported') entry.noModule = false;
    const ids = { 'boot-status': status, 'boot-help': help, 'app-entry': entry };
    runInNewContext(startup, {
      document: { getElementById: id => ids[id] },
      window: { setTimeout(handler) { timedOut = handler; return 1; }, clearTimeout() {} },
    });
    if (scenario === 'error') {
      moduleError();
      timedOut();
      assert.match(status.textContent, /не смог загрузить файлы/);
    } else if (scenario === 'timeout') {
      timedOut();
      assert.match(status.textContent, /не завершил запуск/);
    } else {
      assert.match(status.textContent, /современном браузере/);
    }
    assert.equal(help.hidden, false);
  }
});
