import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const Gio = (await import('gi://Gio')).default;
const {detectBackendSelectionAsync} = await import('../core/backendDetect.js');
const source = (await fs.readFile(new URL('../extension.js', import.meta.url), 'utf8'))
    .replace(/^import [\s\S]*? from ['"][^'"]+['"];$/gm, '')
    .replace('export default class ', 'return class ');

test('route-off avoids background probes, picker and routing demand coalesce, lock discards pending results', async () => {
    let enabled = false;
    const calls = [];
    const timers = new Map();
    let id = 0;
    const Extension = new Function('Extension', 'Gio', 'detectBackendSelectionAsync', 'invalidateBackendDetectionCaches', source)(
        class {}, Gio, (opts, {cancellable}) => new Promise(resolve => calls.push({opts, cancellable, resolve})), () => {});
    const ext = Object.assign(new Extension(), {
        _isSessionUnlockedAndAlive: () => true,
        _getSettingBool: () => enabled,
        _getSettingString: () => '',
        _modelPicker: {isOpen: false, refreshResultsOnly() {}},
        _updateLocalRouteSuggestion() {},
        _clearTimer: key => timers.delete(key),
        _scheduleTimeout: (_, fn) => { timers.set(++id, fn); return id; },
    });
    ext._scheduleRouteDiscovery();
    assert.equal(timers.size, 0);
    assert.equal(calls.length, 0);
    enabled = true;
    ext._scheduleRouteDiscovery();
    ext._scheduleRouteDiscovery();
    assert.equal(timers.size, 1);
    ext._modelPicker.isOpen = true;
    const pending = ext._refreshAvailableBackendsAsync();
    assert.equal(timers.size, 0);
    assert.deepEqual(calls.map(c => c.opts.configuredBackend), ['zcode', 'codex', 'dsh']);
    ext._cancelAvailabilityProbe();
    for (const c of calls) {
        assert.equal(c.cancellable.is_cancelled(), true);
        c.resolve({available: true});
    }
    await pending;
    assert.equal(ext._cachedAvailableBackends, undefined);
});

test('same executable discovered by name and configured path launches just one version probe', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qc-on-demand-'));
    t.after(() => fs.rm(dir, {recursive: true, force: true}));
    const bin = path.join(dir, 'codex');
    const log = path.join(dir, 'calls');
    const original = process.env.PATH;
    t.after(() => { process.env.PATH = original; });
    process.env.PATH = dir + path.delimiter + original;
    await fs.writeFile(bin, '#!/bin/sh\necho x >> "' + log + '"\n#' + ' '.repeat(2200) +
        '\necho "codex-cli 0.42.0"\n', {mode: 0o700});
    const result = await detectBackendSelectionAsync({configuredBackend: 'codex', codexPath: bin}, {forceRefresh: true});
    assert.equal(result.available, true);
    assert.equal(await fs.readFile(log, 'utf8'), 'x\n');
});
