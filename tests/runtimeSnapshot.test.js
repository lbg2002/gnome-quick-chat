import test from 'node:test';
import assert from 'node:assert/strict';
import {BackendRegistry} from '../core/backendRegistry.js';

test('runtime snapshot rejects stale discovery or stale credentials, including ABA edits', async () => {
    const settings = {backend: 'openai', 'openai-base-url': 'https://example.test/v1'};
    const registry = new BackendRegistry({get_string: key => settings[key] || ''});
    const detect = async () => ({effectiveBackend: 'openai'});
    const loadKey = async url => {
        assert.equal(url, settings['openai-base-url']);
        return 'mock-only';
    };
    const config = await registry.resolveRuntimeSnapshot({detect, loadKey});
    assert.equal(config.openaiApiKey, 'mock-only');
    assert.equal(config.openaiBaseUrl, settings['openai-base-url']);
    await assert.rejects(registry.resolveRuntimeSnapshot({
        detect: async () => { registry.bumpGeneration(); return detect(); },
        loadKey: () => assert.fail('stale discovery must not query credentials'),
    }), /配置已更改/);
    await assert.rejects(registry.resolveRuntimeSnapshot({
        detect, loadKey: async () => {
            registry.bumpGeneration();
            registry.bumpGeneration();
            return 'obsolete';
        },
    }), /配置已更改/);
    await assert.rejects(registry.resolveRuntimeSnapshot({
        detect, loadKey: async () => {
            settings['openai-base-url'] = 'https://example.invalid/v1';
            return 'obsolete';
        },
    }), /配置已更改/);
});
