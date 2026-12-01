import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {excerptMemoryNote, MarkdownMemory} from '../core/markdownMemory.js';

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

async function rejects(operation, expected) {
    try {
        await operation();
    } catch (error) {
        assert(error.message.includes(expected), 'Unexpected failure: ' + error.message);
        return;
    }
    throw new Error('Expected rejection: ' + expected);
}

const root = GLib.dir_make_tmp('quickchat-memory-test-XXXXXX');
const computer = new MarkdownMemory('/tmp/workspace-a', root);
const switchedBackend = new MarkdownMemory('/tmp/workspace-a', root);
const otherWorkspace = new MarkdownMemory('/tmp/workspace-b', root);
const topic = 'memory://computer/desktop-apps.md';
const projectTopic = 'memory://project/preview.md';
const edits = [
    {scope: 'computer', name: 'MEMORY.md', markdown: '[浏览器](desktop-apps.md)'},
    {scope: 'computer', name: 'desktop-apps.md', markdown: '使用系统默认浏览器。'},
    {scope: 'project', name: 'MEMORY.md', markdown: '[预览](preview.md)'},
    {scope: 'project', name: 'preview.md', markdown: '先检查本项目配置。'},
];
try {
    const initial = await computer.snapshot();
    assert(initial.notes.size === 0, 'Empty memory');
    assert((await computer.edit(initial, new Map(), JSON.stringify(edits), () => true)).length === 4,
        'Model-authored Markdown files saved');
    const snapshot = await switchedBackend.snapshot();
    const recalled = await switchedBackend.recall(snapshot, JSON.stringify([topic, projectTopic, 'file:///etc/passwd']));
    assert(recalled.size === 2 && recalled.get(topic) === edits[1].markdown, 'Shared notes read back');
    assert(!(await otherWorkspace.snapshot()).notes.has(projectTopic), 'Project memory isolated');
    // Hold the first group to ensure all six reads are dispatched before any finishes.
    const readSearchNote = computer._readSearchNote.bind(computer);
    let active = 0;
    let peak = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const searchSnapshot = {indexes: snapshot.indexes, notes: new Map(snapshot.notes)};
    for (let index = 0; index < 10; index++) {
        const name = 'absent-' + index + '.md';
        searchSnapshot.notes.set('memory://computer/' + name, {scope: 'computer', name});
    }
    computer._readSearchNote = async path => {
        active++;
        peak = Math.max(peak, active);
        if (active === 6) release();
        try {
            await gate;
            return await readSearchNote(path);
        } finally {
            active--;
        }
    };
    // Directory checks are asynchronous, so an idle callback can run before
    // any reader reaches the gate. Keep a deadline for broken implementations.
    let deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
        deadline = 0;
        release();
        return GLib.SOURCE_REMOVE;
    });
    try {
        await computer._search(searchSnapshot, computer._searchQuery('浏览器'));
    } finally {
        if (deadline) GLib.source_remove(deadline);
    }
    delete computer._readSearchNote;
    assert(peak === 6, 'Search overlaps reads up to its concurrency limit');

    const topicPath = computer.path('computer', 'desktop-apps.md');
    const cached = computer._noteCache.get(topicPath);
    assert(cached?.markdown === edits[1].markdown, 'Search caches bounded topic content');
    await computer.search(snapshot, '浏览器');
    assert(computer._noteCache.get(topicPath) === cached, 'Unchanged topic uses its cache entry');

    const cacheEdit = {...edits[1], markdown: '浏览器使用桌面关联。'};
    await computer.edit(snapshot, recalled, JSON.stringify([cacheEdit]), () => true);
    assert(!computer._noteCache.has(topicPath), 'Edit clears the cached topic');
    const updated = await computer.search(snapshot, '桌面关联', {previousReferences: [topic]});
    assert(updated.get(topic) === cacheEdit.markdown, 'Search loads updated note content');
    await computer.edit(snapshot, new Map([[topic, cacheEdit.markdown]]), JSON.stringify([edits[1]]), () => true);
    const hit = await computer.search(snapshot, '需要查看配置');
    assert(hit.size === 1 && hit.get(projectTopic) === edits[3].markdown,
        'Search reaches a useful word present only in the note body');
    assert((await computer.search(snapshot, '火星轨道')).size === 0, 'Unrelated query sends no topics');
    assert((await otherWorkspace.search(await otherWorkspace.snapshot(), '配置')).size === 0,
        'Body search excludes other workspaces');
    const correction = await computer.search(snapshot, '以后改用另一个', {previousReferences: [topic]});
    assert(correction.get(topic) === edits[1].markdown, 'Contextual correction keeps prior reference');
    const excerpt = excerptMemoryNote('背景说明。'.repeat(360) + '\nOCR 调用方法在这里。', 'OCR');
    assert(excerpt.includes('OCR 调用方法') && excerpt.length < 1100,
        'Late keyword match is included in the bounded excerpt');
    const info = Gio.File.new_for_path(computer.path('computer', 'desktop-apps.md'))
        .query_info('unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    assert((info.get_attribute_uint32('unix::mode') & 0o777) === 0o600, 'Private topic file');

    const replacement = {...edits[1], markdown: '每次重新查询系统的 HTTPS 关联。'};
    await switchedBackend.edit(snapshot, recalled, JSON.stringify([replacement]), () => true);
    const externalHit = await computer.search(snapshot, 'HTTPS');
    assert(externalHit.get(topic) === replacement.markdown, 'Cached search detects edits by another instance');
    const current = await computer.recall(await computer.snapshot(), JSON.stringify([topic]));
    assert(current.get(topic) === replacement.markdown, 'Second writer updates the shared topic');
    let rejected = false;
    try { await computer.edit(snapshot, recalled, JSON.stringify([edits[1]]), () => true); }
    catch (_) { rejected = true; }
    assert(rejected, 'Stale edits rejected');
    rejected = false;
    try {
        await computer.edit(snapshot, recalled, JSON.stringify([{...replacement, name: '../outside.md'}]), () => true);
    } catch (_) { rejected = true; }
    assert(rejected, 'Outside paths rejected');
    const beforeForget = await computer.snapshot();
    await rejects(() => computer.edit(beforeForget, current, JSON.stringify([
        {scope: 'computer', name: 'unlisted.md', markdown: 'missing index'},
    ]), () => true), '添加主题的相对链接');
    await rejects(() => computer.edit(beforeForget, current, JSON.stringify([
        {...edits[1], markdown: null},
    ]), () => true), '移除链接');
    await rejects(() => computer.edit(beforeForget, current, JSON.stringify([
        {...edits[0], markdown: '[失效](unlisted.md)'},
    ]), () => true), '没有对应文件');

    const projectPath = computer.path('project', 'preview.md');
    const journal = JSON.stringify({projectId: computer.projectId, edits: [
        {...edits[3], before: edits[3].markdown, markdown: 'Prepared next version'},
    ]});
    await switchedBackend.search(snapshot, '预览');
    assert(switchedBackend._noteCache.has(projectPath), 'Project note is cached before recovery');
    GLib.file_set_contents(computer.journal, journal);
    assert((await switchedBackend.recall(snapshot, JSON.stringify([projectTopic]))).get(projectTopic) ===
        'Prepared next version', 'A new instance replays a valid journal');
    assert(!switchedBackend._noteCache.has(projectPath), 'Journal recovery invalidates its cached note');
    GLib.file_set_contents(computer.journal, journal);
    GLib.file_set_contents(projectPath, 'Hand edited after interruption');
    assert((await otherWorkspace.snapshot()).notes.has(topic), 'Conflict does not block unrelated workspace');
    assert((await switchedBackend.recall(snapshot, JSON.stringify([projectTopic]))).get(projectTopic) ===
        'Hand edited after interruption', 'Recovery preserves hand-edited note');
    assert(!GLib.file_test(computer.journal, GLib.FileTest.EXISTS), 'Conflict is detached from active journal');
    const enumerator = Gio.File.new_for_path(root).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let archive;
    for (let item; (item = enumerator.next_file(null));) {
        if (item.get_name().startsWith('.conflict-')) archive = item.get_name();
    }
    enumerator.close(null);
    assert(archive && new TextDecoder().decode(GLib.file_get_contents(root + '/' + archive)[1]) === journal,
        'Prepared changes preserved for manual recovery');

    const invalidUtf8 = Uint8Array.of(0xC3, 0x28);
    for (const manual of ['x'.repeat(9000), invalidUtf8]) {
        GLib.file_set_contents(computer.journal, journal);
        GLib.file_set_contents(projectPath, manual);
        assert((await otherWorkspace.snapshot()).notes.has(topic), 'Unreadable project note is isolated');
        const actual = GLib.file_get_contents(projectPath)[1];
        const expected = typeof manual === 'string' ? new TextEncoder().encode(manual) : manual;
        assert(actual.length === expected.length && actual.every((byte, index) => byte === expected[index]),
            'Oversized or invalid UTF-8 manual note preserved byte for byte');
        assert(!GLib.file_test(computer.journal, GLib.FileTest.EXISTS), 'Unreadable note detached the journal');
    }
    for (const damaged of ['{broken', invalidUtf8, JSON.stringify({
        projectId: computer.projectId, edits: [{...edits[3], name: '../outside.md', before: null}],
    })]) {
        GLib.file_set_contents(computer.journal, damaged);
        assert((await otherWorkspace.snapshot()).notes.has(topic), 'Malformed journal does not block readers');
        assert(!GLib.file_test(computer.journal, GLib.FileTest.EXISTS), 'Malformed journal detached');
    }
    const archived = Gio.File.new_for_path(root).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    const invalidLogs = [];
    const conflictLogs = [];
    for (let item; (item = archived.next_file(null));) {
        const name = item.get_name();
        if (name.startsWith('.invalid-')) invalidLogs.push(name);
        else if (name.startsWith('.conflict-')) conflictLogs.push(name);
    }
    archived.close(null);
    assert(invalidLogs.length === 3 && conflictLogs.length === 3, 'All original journal data retained');
    assert(invalidLogs.some(name => {
        const bytes = GLib.file_get_contents(root + '/' + name)[1];
        return bytes.length === invalidUtf8.length && bytes.every((byte, index) => byte === invalidUtf8[index]);
    }), 'Invalid UTF-8 journal archived byte for byte');

    await computer.search(snapshot, 'HTTPS');
    assert(computer._noteCache.has(topicPath), 'Topic is cached before deletion');
    const forget = await computer.edit(await computer.snapshot(), current, JSON.stringify([
        {...edits[0], markdown: ''}, {...edits[1], markdown: null},
    ]), () => true);
    assert(forget.some(change => change.address === topic && change.kind === 'deleted') &&
        !forget.some(change => change.kind === 'unindexed'), 'Explicit deletion reported exactly once');
    assert(!computer._noteCache.has(topicPath), 'Deletion clears the cached topic');
    const indexPath = computer.path('computer', 'MEMORY.md');
    assert((await computer.search(snapshot, '浏览器')).size === 0, 'Stale snapshots cannot recall unindexed notes');
    GLib.file_set_contents(indexPath, edits[0].markdown);
    // Exercise replacement of a populated cache entry, rather than an empty miss.
    GLib.file_set_contents(topicPath, '浏览器缓存');
    await computer.search(snapshot, '浏览器');
    assert(computer._noteCache.has(topicPath), 'Replacement topic is cached');
    GLib.file_set_contents(topicPath, 'x'.repeat(8193));
    await rejects(() => computer.search(snapshot, '浏览器'), '大小上限');
    assert(!computer._noteCache.has(topicPath), 'An oversized replacement invalidates the cache');
    GLib.file_set_contents(topicPath, '浏览器缓存');
    await computer.search(snapshot, '浏览器');
    Gio.File.new_for_path(topicPath).delete(null);
    Gio.File.new_for_path(topicPath).make_symbolic_link(computer.path('project', 'preview.md'), null);
    await rejects(() => computer.search(snapshot, '浏览器'), '符号链接');
    assert(!computer._noteCache.has(topicPath), 'A symlink replacement invalidates the cache');
    Gio.File.new_for_path(topicPath).delete(null);
    GLib.file_set_contents(indexPath, '');
    assert(!(await computer.snapshot()).notes.has(topic) &&
        !GLib.file_test(computer.path('computer', 'desktop-apps.md'), GLib.FileTest.EXISTS), 'Forgotten topic deleted');

    const ranked = new MarkdownMemory('/tmp/ranking', GLib.build_filenamev([root, 'ranking']));
    const rankingEdits = [
        {scope: 'computer', name: 'MEMORY.md', markdown: '[A](a.md)\n[B](b.md)\n[C](c.md)'},
        {scope: 'project', name: 'MEMORY.md', markdown: '[D](d.md)'},
        {scope: 'computer', name: 'a.md', markdown: '# Deploy zephyr\ncommon'},
        {scope: 'computer', name: 'b.md', markdown: 'deploy common\n```sh\n# zephyr\n```'},
        {scope: 'computer', name: 'c.md', markdown: 'deploy common '.repeat(20)},
        {scope: 'project', name: 'd.md', markdown: '# Deploy zephyr\ncommon'},
    ];
    await ranked.edit(await ranked.snapshot(), new Map(), JSON.stringify(rankingEdits), () => true);
    const expected = ['memory://project/d.md', 'memory://computer/a.md', 'memory://computer/b.md'];
    let recoveryProbes = 0;
    const recover = ranked._recover.bind(ranked);
    ranked._recover = () => { recoveryProbes++; return recover(); };
    const prepared = await ranked.prepareSearch('ＤＥＰＬＯＹ zephyr');
    assert(recoveryProbes === 0 && JSON.stringify([...prepared.notes.keys()]) === JSON.stringify(expected),
        'Combined retrieval gives heading hits more weight than fenced comments and favors tied project notes');
    assert((await ranked.search(prepared.snapshot, 'common')).size === 0,
        'A widespread body term alone cannot retrieve notes');
    const byAddress = await ranked.search(prepared.snapshot, 'memory://computer/c.md');
    assert(byAddress.get('memory://computer/c.md') === rankingEdits[4].markdown,
        'An exact memory address returns the unmodified full note');
    assert(ranked._noteCache.get(ranked.path('computer', 'b.md')).headings.length === 0,
        'Cache stores parsed fields without treating code comments as headings');
    const idfEdits = [
        {...rankingEdits[2], markdown: '# anchor raretoken'},
        {...rankingEdits[3], markdown: '# anchor common'},
        {...rankingEdits[5], markdown: '# common filler'},
    ];
    await ranked.edit(prepared.snapshot, await ranked.recall(prepared.snapshot, JSON.stringify(expected)),
        JSON.stringify(idfEdits), () => true);
    const idfRanked = await ranked.prepareSearch('anchor common raretoken');
    assert([...idfRanked.notes.keys()][0] === 'memory://computer/a.md',
        'With equal heading lengths, rarer terms outrank a more frequent corpus term');
    const idfRecalled = await ranked.recall(idfRanked.snapshot, JSON.stringify(expected));
    await ranked.edit(idfRanked.snapshot, idfRecalled, JSON.stringify(rankingEdits
        .filter(edit => ['a.md', 'b.md', 'd.md'].includes(edit.name))), () => true);
    const updatedBody = '# Deploy zephyr\nexternal checkpoint';
    GLib.file_set_contents(ranked.journal, JSON.stringify({projectId: ranked.projectId, edits: [
        {...rankingEdits[2], before: rankingEdits[2].markdown, markdown: updatedBody},
    ]}));
    recoveryProbes = 0;
    const refreshed = await ranked.refreshRecallOrSearch(prepared.snapshot, ['memory://computer/a.md'], 'zephyr');
    assert(recoveryProbes === 1 && refreshed.notes.get('memory://computer/a.md') === updatedBody,
        'Combined refresh probes the journal once and recalls the replayed version');
    GLib.file_set_contents(ranked.journal, JSON.stringify({projectId: ranked.projectId, edits: [
        {...rankingEdits[0], before: rankingEdits[0].markdown, markdown: '[B](b.md)'},
    ]}));
    recoveryProbes = 0;
    const recovered = await ranked.prepareSearch('deploy zephyr');
    assert(recoveryProbes === 1 && !recovered.snapshot.notes.has('memory://computer/a.md') &&
        !recovered.notes.has('memory://computer/a.md'), 'Preparation searches the freshly replayed index');
    const emptied = await ranked.prepareSearch('unrelated');
    assert(emptied.notes.size === 0, 'An unmatched query has no notes to refresh');
    GLib.file_set_contents(ranked.journal, JSON.stringify({projectId: ranked.projectId, edits: [
        {...rankingEdits[3], before: rankingEdits[3].markdown, markdown: '# uniquecheckpoint'},
    ]}));
    assert((await ranked.search(emptied.snapshot, '  ')).size === 0 &&
        !GLib.file_test(ranked.journal, GLib.FileTest.EXISTS), 'Empty search still recovers a newly published journal');
    assert((await ranked.refreshRecallOrSearch(emptied.snapshot, [], 'uniquecheckpoint')).notes.has('memory://computer/b.md'),
        'An unchanged index with zero previous hits is searched again');

    // Sparse single-note corpus: rare multi-term English/TitleCase query term (non-ALLCAPS) still hits its note
    const singleNoteRoot = GLib.dir_make_tmp('quickchat-single-note-XXXXXX');
    try {
        const single = new MarkdownMemory('/tmp/single', singleNoteRoot);
        await single.edit(await single.snapshot(), new Map(), JSON.stringify([
            {scope: 'computer', name: 'MEMORY.md', markdown: '[预览](preview.md)'},
            {scope: 'computer', name: 'preview.md', markdown: 'Verified shared-memory note'},
        ]), () => true);
        const hit = await single.prepareSearch('查看 Verified 的记录 TEST_MEMORY_RECALL');
        assert(hit.notes.get('memory://computer/preview.md') === 'Verified shared-memory note',
            'Single-note sparse corpus retrieves rare TitleCase English query hit');
    } finally {
        Gio.Subprocess.new(['rm', '-rf', '--', singleNoteRoot], Gio.SubprocessFlags.NONE).wait_check(null);
    }

    // Subject matches appearing across >=2 of 3 notes (same topic across computer & project) must still qualify
    const sharedTopicRoot = GLib.dir_make_tmp('quickchat-shared-subj-XXXXXX');
    try {
        const sharedSubj = new MarkdownMemory('/tmp/shared-subj', sharedTopicRoot);
        await sharedSubj.edit(await sharedSubj.snapshot(), new Map(), JSON.stringify([
            {scope: 'computer', name: 'MEMORY.md', markdown: '[预览](preview.md) [保留](keep.md)'},
            {scope: 'computer', name: 'preview.md', markdown: 'Before'},
            {scope: 'computer', name: 'keep.md', markdown: 'Keep body'},
            {scope: 'project', name: 'MEMORY.md', markdown: '[项目预览](preview.md)'},
            {scope: 'project', name: 'preview.md', markdown: 'Delete body'},
        ]), () => true);
        const both = await sharedSubj.prepareSearch('更新预览笔记 TEST_MIXED_RECEIPT');
        assert(both.notes.has('memory://computer/preview.md') && both.notes.has('memory://project/preview.md'),
            'Subject matches across both computer and project scopes qualify even when df > N/2');
    } finally {
        Gio.Subprocess.new(['rm', '-rf', '--', sharedTopicRoot], Gio.SubprocessFlags.NONE).wait_check(null);
    }

    // A second process holds the same kernel lock while publishing a journal.
    // Killing it after publication must allow the reader to resume and replay.
    const holder = Gio.Subprocess.new(['flock', '--exclusive', '--no-fork', '--', ranked.root,
        '/bin/sh', '-c', 'printf 1; exec /bin/cat >/dev/null'],
    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
    try {
        assert(holder.get_stdout_pipe().read_bytes(1, null).get_size() === 1, 'External writer holds the lock');
        GLib.file_set_contents(ranked.journal, JSON.stringify({projectId: ranked.projectId, edits: [
            {...rankingEdits[3], before: '# uniquecheckpoint', markdown: '# recoveredcheckpoint'},
        ]}));
        let finished = false;
        let waiting;
        const reachedLock = new Promise(resolve => { waiting = resolve; });
        const lock = ranked._withWriterLock.bind(ranked);
        ranked._withWriterLock = operation => {
            waiting();
            return lock(operation);
        };
        const competingEdit = ranked.edit(recovered.snapshot,
            new Map([['memory://computer/b.md', '# uniquecheckpoint']]),
            JSON.stringify([{...rankingEdits[3], markdown: '# conflicted'}]), () => true)
            .finally(() => { finished = true; });
        try {
            await reachedLock;
            await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            }));
            assert(!finished && GLib.file_test(ranked.journal, GLib.FileTest.EXISTS),
                'The second writer waits without replacing the pending journal');
            holder.force_exit();
            await rejects(() => competingEdit, '已被编辑');
            assert((await ranked.prepareSearch('recoveredcheckpoint')).notes.has('memory://computer/b.md'),
                'The surviving writer replays the transaction and rejects its own stale edit');
        } finally {
            delete ranked._withWriterLock;
        }
    } finally {
        holder.force_exit();
        holder.wait(null);
    }

    const readSnapshot = ranked._readSnapshot.bind(ranked);
    ranked._readSnapshot = async () => {
        const result = await readSnapshot();
        delete ranked._readSnapshot;
        GLib.file_set_contents(ranked.journal, JSON.stringify({projectId: ranked.projectId, edits: [
            {...rankingEdits[0], before: '[B](b.md)', markdown: '\n'},
            {...rankingEdits[3], before: '# recoveredcheckpoint', markdown: null},
        ]}));
        return result;
    };
    assert(!(await ranked.prepareSearch('recoveredcheckpoint')).snapshot.notes.has('memory://computer/b.md'),
        'A transaction published during the optimistic read triggers recovery and a fresh snapshot');
    assert(!ranked._noteCache.has(ranked.path('computer', 'b.md')), 'Recovered deletions clear cached fields');
    GLib.file_set_contents(ranked.path('computer', 'b.md'), rankingEdits[3].markdown);

    const inFlightRead = ranked._readSearchNote(ranked.path('computer', 'b.md'));
    ranked.clearCache();
    await inFlightRead;
    assert(ranked._noteCache.size === 0, 'Cache releases parsed fields and an in-flight read cannot repopulate it');

    const lengthy = '# Parent\n' + 'intro '.repeat(250) + '\n## Build zephyr\n- Keep this step\n' +
        '~~~~sh\n# fake heading\n' + 'echo background\n'.repeat(105) +
        'zephyr --checkpoint\n' + '😀'.repeat(520) + '\n~~~~\n## Other\nUnrelated';
    const sectionExcerpt = excerptMemoryNote(lengthy, 'zephyr checkpoint');
    assert(sectionExcerpt.startsWith('# Parent\n## Build zephyr\n- Keep this step') &&
        sectionExcerpt.includes('zephyr --checkpoint') && sectionExcerpt.endsWith('\n~~~~') &&
        sectionExcerpt.includes('…') && new TextEncoder().encode(sectionExcerpt).length <= 1000 &&
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(sectionExcerpt),
    'Excerpt preserves heading ancestry, bullets, relevant code, closing fence, and Unicode');

    const shortUnclosed = excerptMemoryNote('~~~js\n示例', '示例');
    assert(shortUnclosed.endsWith('\n~~~'), 'A short unclosed fence is closed in the excerpt');
    const unicode = excerptMemoryNote('汉'.repeat(300) + '😀'.repeat(100), '');
    assert(new TextEncoder().encode(unicode).length <= 1000 && !unicode.includes('�'),
        'Multibyte clipping respects the byte budget and complete code points');

    const longBullet = '# Config\n- ' + 'background '.repeat(180) + 'remember checkpoint at the end';
    assert(excerptMemoryNote(longBullet, 'checkpoint').includes('- …') &&
        excerptMemoryNote(longBullet, 'checkpoint').includes('checkpoint'),
    'A matching term late on a long bullet survives clipping');

    const eviction = new MarkdownMemory('/tmp/eviction', root);
    for (let index = 0; index < 129; index++) {
        const path = eviction.path('computer', `eviction-${index}.md`);
        GLib.file_set_contents(path, 'bounded');
        await eviction._readSearchNote(path);
    }
    assert(eviction._noteCache.size === 128 &&
        !eviction._noteCache.has(eviction.path('computer', 'eviction-0.md')), 'Cache evicts past 128 notes');
} finally {
    const cleanup = Gio.Subprocess.new(['rm', '-rf', '--', root], Gio.SubprocessFlags.NONE);
    cleanup.wait_check(null);
}
print('GJS Markdown memory storage passed');
