import test from 'node:test';
import assert from 'node:assert/strict';
import {readReleaseInfo} from '../core/updateManager.js';
import {applyDebianUpdate} from '../core/debianUpdate.js';

const pkg = 'gnome-shell-extension-quick-chat';
const name = pkg + '_0.4.0_all.deb';
const sha = 'a'.repeat(64);
const root = 'https://github.com/lbg2002/gnome-quick-chat/releases/download/v0.4.0/';
const asset = file => ({name:file, size:10, state:'uploaded', browser_download_url:root + file, digest:'sha256:' + sha});
const info = deb => ({...readReleaseInfo({tag_name:'v0.4.0', assets:[deb, asset('SHA256SUMS')]}), hasUpdate:true});
const release = info(asset(name));

function fixture(overrides = {}) {
    let current = '0.3.14';
    const calls = [];
    const deps = {
        systemOnly: () => true,
        download: async file => file === release.deb ? new Uint8Array(10)
            : new TextEncoder().encode(sha + '  ' + name),
        checksum: () => sha,
        stage: async () => '/tmp/fixture.deb',
        command: async argv => argv[0].endsWith('dpkg-query') ? 'installed ' + current + ' all' :
            {Package:pkg, Architecture:'all', Version:'0.4.0'}[argv.at(-1)],
        authorize: async argv => { calls.push(argv); current = '0.4.0'; },
        checkCancelled: () => {},
        ...overrides,
    };
    return {calls, run: () => applyDebianUpdate(release, current, deps)};
}

test('DEB must match release tag, URL, upload state and digest', () => {
    for (const invalid of [asset(pkg + '_0.3.1_all.deb'), {...asset(name), state:'starter'},
        {...asset(name), digest:null}, {...asset(name), browser_download_url:'https://example.com/'+name}])
        assert.equal(info(invalid).deb, null);
});

test('one authorized transaction uses apt with removal prohibited', async () => {
    const {run, calls} = fixture();
    await run();
    assert.deepEqual(calls, [['/usr/bin/pkexec', '--disable-internal-agent', '/usr/bin/apt-get',
        'install', '--no-remove', '--no-install-recommends', '-y', '/tmp/fixture.deb']]);
});

test('mixed install, altered package, wrong fields and cancellation never authorize', async () => {
    for (const invalid of [
        {systemOnly: () => false}, {checksum: () => 'b'.repeat(64)},
        {download: async () => new Uint8Array(1)},
        {command: async () => 'installed 0.3.14 all'},
        {checkCancelled: () => { throw new Error('cancel'); }},
    ]) {
        const {run, calls} = fixture(invalid);
        await assert.rejects(run);
        assert.equal(calls.length, 0);
    }
});

test('authorization refusal and unchanged installed version are not success', async () => {
    await assert.rejects(fixture({authorize: async () => {throw new Error('denied');}}).run(), /denied/);
    await assert.rejects(fixture({authorize: async () => {}}).run(), /版本/);
});
