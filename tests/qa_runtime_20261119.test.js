import test from 'node:test';
import assert from 'node:assert/strict';
import {deleteSessionDirectoryWithIo, SessionStoreEngine} from '../core/sessionEngine.js';

const root = '/tmp/quick-chat-qa-delete';
const id = 'qa_delete';
const original = root + '/' + id;
const staged = root + '/.qc-trash-' + id + '-uuid';

function fixture(entries = ['messages.jsonl', 'meta.json']) {
    const dirs = new Map([[original, entries]]);
    return {
        dirs,
        newId: () => 'uuid',
        pathType: async path => path === root || dirs.has(path) ? 'directory' : 'missing',
        listDir: async path => dirs.get(path).map(name => ({name, isRegular: true})),
        async moveDirectory(from, to) {
            assert.ok(dirs.has(from) && !dirs.has(to));
            dirs.set(to, dirs.get(from));
            dirs.delete(from);
        },
        async trashDirectory(dir) {
            assert.equal(dir, staged);
            assert.deepEqual(dirs.get(dir), entries);
            dirs.delete(dir);
        },
        unlink() { assert.fail('No record-by-record deletion'); },
        rmdir() { assert.fail('No partial deletion'); },
    };
}

test('QA-04: EACCES is reported before touching any record', async () => {
    const io = fixture();
    io.moveDirectory = async () => { throw new Error('EACCES'); };
    const res = await deleteSessionDirectoryWithIo(root, id, io);
    assert.equal(res.ok, false);
    assert.match(res.error, /EACCES/);
    assert.deepEqual(io.dirs.get(original), ['messages.jsonl', 'meta.json']);
});

test('QA-04: successful removal remains idempotent, moves the whole session once', async () => {
    const io = fixture();
    assert.equal((await deleteSessionDirectoryWithIo(root, id, io)).ok, true);
    assert.equal(io.dirs.size, 0);
    assert.equal((await deleteSessionDirectoryWithIo(root, id, io)).absent, true);
});

test('QA-04: unknown file/ENOTEMPTY fails before moving the original, not after unlink', async () => {
    const io = fixture(['messages.jsonl', 'other.txt']);
    const res = await deleteSessionDirectoryWithIo(root, id, io);
    assert.equal(res.ok, false);
    assert.match(res.error, /未知文件/);
    assert.deepEqual(io.dirs.get(original), ['messages.jsonl', 'other.txt']);
});

test('QA-04: Trash failure rolls back, failed rollback retains the complete quarantine path', async () => {
    for (const rollbackFails of [false, true]) {
        const io = fixture();
        io.trashDirectory = async () => {
            if (rollbackFails) io.moveDirectory = async () => { throw new Error('ENOSPC'); };
            throw new Error('Trash unsupported');
        };
        const res = await deleteSessionDirectoryWithIo(root, id, io);
        assert.equal(res.ok, false);
        assert.equal(res.recoveryPath, rollbackFails ? staged : undefined);
        assert.deepEqual(io.dirs.get(res.recoveryPath ?? original), ['messages.jsonl', 'meta.json']);
    }
});

test('QA-04: late protection, concurrent open and duplicate delete cannot consume staged data', async () => {
    const io = fixture();
    let eligible = true;
    const move = io.moveDirectory;
    io.moveDirectory = async (from, to) => {
        await move(from, to);
        if (to !== staged) return;
        assert.equal((await deleteSessionDirectoryWithIo(root, id, io)).skipped, true);
        assert.throws(() => new SessionStoreEngine(id, {sessionsRootDir: root, io}), /回收站/);
        eligible = false;
    };
    assert.equal((await deleteSessionDirectoryWithIo(root, id, io, {canDelete: () => eligible})).ok, false);
    assert.deepEqual(io.dirs.get(original), ['messages.jsonl', 'meta.json']);
});
