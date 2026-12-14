// Isolated native GIO integration check. Only creates a synthetic, private
// session under a unique temp root; do not use the real desktop's Trash.
import GLib from 'gi://GLib';
import {listStoredSessionsAsync, createGioSessionIo, deleteStoredSessionAsync, storedSessionExistsAsync} from '../core/sessionStore.js';
import {deleteSessionDirectoryWithIo} from '../core/sessionEngine.js';

if (!GLib.getenv('QUICK_CHAT_TEST_ISOLATED') || !GLib.get_home_dir().startsWith('/tmp/') ||
    !GLib.get_user_data_dir().startsWith(GLib.get_home_dir() + '/')) throw new Error('Require isolated HOME and XDG');
const root = GLib.build_filenamev([GLib.get_user_data_dir(), 'quarantine-test-' + GLib.uuid_string_random()]);
const id = 'qa-session';
const dir = root + '/' + id;
if (GLib.mkdir_with_parents(dir, 0o700) !== 0) throw new Error('mkdir');
const io = createGioSessionIo();
const check = (ok, message) => { if (!ok) throw new Error(message); };
await io.replaceFile(dir + '/messages.jsonl', 'synthetic-data');
check(await storedSessionExistsAsync(id, root), 'missing session');
await io.replaceFile(dir + '/meta.json', JSON.stringify({
    updatedAt: Date.now(), preview: 'synthetic', hotMessageCount: 1, archivedMessageCount: 0,
}));
let fast = null;
const sessions = await listStoredSessionsAsync({
    sessionsRootDir: root, metadataOnly: true, onRecent: rows => { fast = rows; },
});
check(fast?.[0]?.sessionId === id && sessions[0]?.sessionId === id, 'GIO recent metadata mismatch');
const fault = await deleteSessionDirectoryWithIo(root, id, {...io,
    trashDirectory: async () => { throw new Error('simulated trash failure'); }});
check(!fault.ok && fault.error.includes('simulated trash failure'), JSON.stringify(fault));
check((await io.readText(dir + '/messages.jsonl')) === 'synthetic-data', 'rollback did not restore data');
const result = await deleteStoredSessionAsync(id, {sessionsRootDir: root});
check(result.ok && !result.absent, JSON.stringify(result));
check(!await storedSessionExistsAsync(id, root), 'still present');
print('GIO quarantine, rollback, Trash and targeted session lookup passed');
