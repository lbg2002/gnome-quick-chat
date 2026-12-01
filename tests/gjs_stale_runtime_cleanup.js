import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {sweepRuntimeFiles} from '../backendClient.js';
import {APP_DIR_NAME, cleanupStaleRuntimeFilesAsync, getPrivateRuntimeDir} from '../core/paths.js';

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

const root = GLib.dir_make_tmp('quickchat-runtime-test-XXXXXX');
const dir = GLib.build_filenamev([root, APP_DIR_NAME]);
const path = name => GLib.build_filenamev([dir, name]);
const stale = path('zcode-provider-aaaaaaaa.json');
const fresh = path('zcode-prompt-bbbbbbbb.txt');
const link = path('zcode-provider-cccccccc.json');
const subdir = path('zcode-provider-dddddddd.json');
const unrelated = path('unrelated.txt');
const nearMatch = path('zcode-provider-eeeeeeee.json ');
const retryBase = GLib.build_filenamev([root, 'retry']);
const retryDir = GLib.build_filenamev([retryBase, APP_DIR_NAME]);
const retryFile = GLib.build_filenamev([retryDir, 'zcode-provider-aaaaaaaa.json']);
const noFollow = Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS;
const exists = file => GLib.file_test(file, GLib.FileTest.EXISTS);
try {
    assert(getPrivateRuntimeDir(root) === dir, 'Private runtime directory must be inside the fixture');
    for (const file of [stale, fresh, unrelated, nearMatch]) GLib.file_set_contents(file, 'fixture');
    const old = GLib.DateTime.new_now_utc().to_unix() - 7200;
    Gio.File.new_for_path(link).make_symbolic_link(unrelated, null);
    GLib.mkdir_with_parents(subdir, 0o700);
    for (const file of [stale, unrelated, nearMatch, subdir, link]) {
        Gio.File.new_for_path(file).set_attribute_uint64('time::modified', old, noFollow, null);
    }

    const cancelled = new Gio.Cancellable();
    cancelled.cancel();
    assert((await cleanupStaleRuntimeFilesAsync({cancellable: cancelled, runtimeBaseDir: root})).removed.length === 0 &&
        exists(stale), 'Cancelled cleanup must leave stale files alone');
    const inFlight = new Gio.Cancellable();
    const interrupted = cleanupStaleRuntimeFilesAsync({cancellable: inFlight, runtimeBaseDir: root});
    inFlight.cancel();
    assert((await interrupted).removed.length === 0 && exists(stale),
        'Cancellation during asynchronous discovery must leave stale files alone');
    const cleanup = cleanupStaleRuntimeFilesAsync({runtimeBaseDir: root});
    assert(exists(stale), 'Cleanup must not synchronously delete files');
    const {removed, skipped} = await cleanup;
    assert(removed.length === 1 && removed[0] === stale && !exists(stale), 'Stale managed file must be removed');
    assert(skipped.length === 5 && exists(fresh) && exists(unrelated) && exists(nearMatch), 'Fresh and unrelated files must be kept');
    assert(GLib.file_test(link, GLib.FileTest.IS_SYMLINK), 'Symlinks must be kept');
    assert(GLib.file_test(subdir, GLib.FileTest.IS_DIR), 'Directories must be kept');
    const makeStale = file => {
        GLib.file_set_contents(file, 'stale');
        Gio.File.new_for_path(file).set_attribute_uint64('time::modified', old, noFollow, null);
    };
    makeStale(stale);
    const [first, second] = await Promise.all([sweepRuntimeFiles(root), sweepRuntimeFiles(root)]);
    assert(first === second && first.completed && !exists(stale), 'Concurrent callers share one successful sweep');
    makeStale(stale);
    await sweepRuntimeFiles(root);
    assert(exists(stale), 'Reconnect during the cooldown skips scanning');

    GLib.mkdir_with_parents(retryBase, 0o700);
    Gio.File.new_for_path(retryDir).make_symbolic_link(dir, null);
    const failed = await sweepRuntimeFiles(retryBase);
    assert(!failed.completed && exists(stale), 'Failed sweeps leave symlinked directories untouched');
    GLib.unlink(retryDir);
    getPrivateRuntimeDir(retryBase);
    makeStale(retryFile);
    assert((await sweepRuntimeFiles(retryBase)).completed && !exists(retryFile) && exists(stale),
        'A failed sweep is immediately retryable and cooldowns are directory-specific');
    print('Async stale runtime cleanup passed');
} finally {
    for (const file of [stale, fresh, unrelated, nearMatch, link, retryFile, retryDir]) GLib.unlink(file);
    for (const folder of [retryDir, retryBase, subdir, dir, root]) GLib.rmdir(folder);
}
