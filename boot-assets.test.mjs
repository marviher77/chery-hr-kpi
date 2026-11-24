import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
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
