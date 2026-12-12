import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    ConnectionTokenRefreshAdapter,
    detectConnectionAuthMode
} = require('../lib/browser/token-refresh-adapter.js');

test('electron mode is a documented no-op and never fetches', async () => {
    let fetched = false;
    const adapter = new ConnectionTokenRefreshAdapter({
        mode: 'electron-security-token',
        fetchFn: async () => {
            fetched = true;
            return { ok: true, status: 200 };
        }
    });
    const result = await adapter.refresh();
    assert.equal(fetched, false);
    assert.equal(result.mode, 'electron-security-token');
    assert.equal(result.refreshed, true);
    assert.equal(result.fetched, false);
    assert.equal(result.reason, 'electron-token-is-main-process-scoped');
});

test('browser mode performs a cache-busting same-origin request', async () => {
    const calls = [];
    const adapter = new ConnectionTokenRefreshAdapter({
        mode: 'browser-connection-token',
        pathname: '/index.html',
        now: () => 1234,
        fetchFn: async (url, init) => {
            calls.push({ url, init });
            return { ok: true, status: 200 };
        }
    });
    const result = await adapter.refresh();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/index.html?gateTokenRefresh=1234');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.cache, 'no-store');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(result.refreshed, true);
    assert.equal(result.fetched, true);
    assert.equal(result.status, 200);
    assert.equal(result.reason, 'browser-token-reissued');
});

test('browser mode preserves an existing query string when adding the cache buster', async () => {
    const calls = [];
    const adapter = new ConnectionTokenRefreshAdapter({
        mode: 'browser-connection-token',
        pathname: '/index.html?port=59230',
        now: () => 77,
        fetchFn: async url => {
            calls.push(url);
            return { ok: true, status: 200 };
        }
    });
    await adapter.refresh();
    assert.equal(calls[0], '/index.html?port=59230&gateTokenRefresh=77');
});

test('browser mode reports a rejected token refresh without claiming recovery', async () => {
    const adapter = new ConnectionTokenRefreshAdapter({
        mode: 'browser-connection-token',
        pathname: '/',
        fetchFn: async () => ({ ok: false, status: 403 })
    });
    const result = await adapter.refresh();
    assert.equal(result.refreshed, false);
    assert.equal(result.fetched, true);
    assert.equal(result.status, 403);
    assert.equal(result.reason, 'browser-token-refresh-rejected');
});

test('browser mode reports a fetch failure while the backend is down', async () => {
    const adapter = new ConnectionTokenRefreshAdapter({
        mode: 'browser-connection-token',
        pathname: '/',
        fetchFn: async () => {
            throw new Error('ECONNREFUSED');
        }
    });
    const result = await adapter.refresh();
    assert.equal(result.refreshed, false);
    assert.equal(result.fetched, true);
    assert.match(result.reason, /^fetch-failed:ECONNREFUSED/);
});

test('renderer detection prefers process, then preload bridge, then user agent', () => {
    assert.equal(detectConnectionAuthMode({ process: { versions: { electron: '45.4.1' } } }), 'electron-security-token');
    assert.equal(detectConnectionAuthMode({ electron: {} }), 'electron-security-token');
    assert.equal(detectConnectionAuthMode({ navigator: { userAgent: 'Mozilla/5.0 Electron/45.4.1 Chrome/142' } }), 'electron-security-token');
    assert.equal(detectConnectionAuthMode({ navigator: { userAgent: 'Mozilla/5.0 Chrome/142' } }), 'browser-connection-token');
});
