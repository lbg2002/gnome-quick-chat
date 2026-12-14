import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {SecretWriteQueue, normalizeEndpointKeyIdentity} from '../core/secretPolicy.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the real preferences handlers, substituting GTK signals and keyring I/O only.
function fixture() {
    const source = readFileSync(new URL('../prefs.js', import.meta.url), 'utf8');
    const handlers = source.slice(source.indexOf('const secretQueue ='), source.indexOf('const sysPromptRow ='));
    const row = {connect(_, fn) { this.changed = fn; }};
    const writes = [];
    const dialogs = [];
    let durable = false;
    let cleanups = 0;
    const window = {
        closed: false,
        connect(_, fn) { this.guard = fn; },
        close() { this.closed = !this.guard(); },
    };
    class AlertDialog {
        add_response() {}
        set_default_response() {}
        set_close_response() {}
        connect(_, fn) { this.respond = value => fn(this, value); }
        present() { dialogs.push(this); }
    }
    const env = {
        window, apiKeyRow: row, secretStatusRow: {}, s: {}, SecretWriteQueue,
        normalizeEndpointKeyIdentity, Adw: {AlertDialog}, getStr: () => 'https://example.org/v1',
        GLib: {timeout_add: () => 123, source_remove() {}},
        inspectEndpointSecurity: () => ({}), endpointSecurityRow: {},
        redactSensitiveText: String, removeTypography: () => cleanups++,
        loadOpenAIApiKeyDetailed: async () => ({apiKey: 'previous'}),
        storeOpenAIApiKey: async (_, draft, endpoint) => {
            writes.push([draft, endpoint]);
            return durable ? {ok: true, storage: 'keyring'} : {ok: true, persisted: false, storage: 'memory'};
        },
        clearOpenAIApiKey: async () => { throw Error('Keyring locked'); },
    };
    const clear = new Function(...Object.keys(env), handlers + '\nreturn triggerClearCurrentEndpointKey;')(...Object.values(env));
    return {window, row, dialogs, writes, clear, unlock() { durable = true; }, cleanups: () => cleanups};
}

test('close during debounce keeps the draft and replays failed memory-only storage only after retry', async () => {
    const f = fixture();
    f.row.text = 'fixture-draft';
    f.row.changed();
    f.window.close();
    f.window.close();
    await tick();
    assert.equal(f.window.closed, false);
    assert.equal(f.row.text, 'fixture-draft');
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.cleanups(), 0);
    assert.deepEqual(f.writes, [['fixture-draft', 'https://example.org/v1']]);
    f.unlock();
    f.dialogs[0].respond('retry');
    await tick();
    assert.equal(f.window.closed, true);
    assert.equal(f.cleanups(), 1);
    assert.deepEqual(f.writes[1], f.writes[0]);
});

test('failed keyring deletion remains visible even after the queue drained; dismissing is not consent to close', async () => {
    const f = fixture();
    await tick();
    f.clear();
    await tick();
    f.window.close();
    assert.equal(f.window.closed, false);
    f.dialogs[0].respond('stay');
    assert.equal(f.window.closed, false);
    f.window.close();
    f.dialogs[1].respond('discard');
    assert.equal(f.window.closed, true);
    assert.equal(f.cleanups(), 1);
});
