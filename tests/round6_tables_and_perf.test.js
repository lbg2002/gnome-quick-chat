import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {MAX_TABLE_ROWS, parseMarkdownBlocks, StreamingMarkdownParser} from '../core/markdownStreamParser.js';
import {buildBudgetedContextMessages, preparePromptWithinBudget} from '../core/contextManager.js';
import {inspectSessionsWithIo, SessionStoreEngine} from '../core/sessionEngine.js';
import {UI_BUFFER_CAPS} from '../core/renderScheduler.js';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const St = (await import('gi://St')).default;
const Clutter = (await import('gi://Clutter')).default;
const {renderCardBodyIncremental} = await import('../ui/markdownRenderer.js');
const {buildAttachmentPreview, countLines, extractFirstNonEmptyLine, sliceFirstLines} =
    await import('../core/attachmentManager.js');
const {loadLocalBackendCatalogAsync, peekCachedBackendCatalog} = await import('../core/backendDetect.js');

const tableLines = [
    '| **Name** | `a | b` | ~~Status~~ |',
    '| :--- | :---: | ---: |',
    '| a\\|b | *emphasis* | [link](https://example.com) |',
    '| `unmatched | <unsafe> | extra | tail |',
    '| single |',
];

test('pipe scanner preserves formatting, separators, and exact source; streaming matches final parse', () => {
    for (const sep of ['\n', '\r\n', '\r']) {
        const tableSource = tableLines.join(sep);
        const source = ['Intro | text', '', tableSource, '# Done | now', '```sh', 'echo hi', '```'].join(sep);
        const expected = parseMarkdownBlocks(source);
        assert.deepEqual(expected.map(block => block.type), ['text', 'table', 'text', 'code']);
        const table = expected[1];
        assert.deepEqual(table.alignments, ['left', 'center', 'right']);
        assert.deepEqual(table.headers.map(cell => cell.pango), ['<b>Name</b>', '<tt>a | b</tt>', '<s>Status</s>']);
        assert.deepEqual(table.rows.map(row => row.map(cell => cell.raw)), [
            ['a|b', '*emphasis*', '[link](https://example.com)'],
            ['`unmatched', '<unsafe>', 'extra'],
            ['single', '', ''],
        ]);
        assert.equal(table.rows[1][1].pango, '&lt;unsafe&gt;');
        assert.equal(table.raw, tableSource);
        assert.equal(table.closed, true);
        for (const chunk of [1, 2, 3, 5, 7, 13]) {
            const parser = new StreamingMarkdownParser();
            for (let end = chunk; end < source.length; end += chunk) parser.update(source.slice(0, end));
            parser.update(source);
            assert.deepEqual(parser.update(source, {finalize: true}).blocks, expected);
        }
    }
    assert.equal(parseMarkdownBlocks('| Only |\n---')[0].type, 'table');
    assert.equal(parseMarkdownBlocks('| ``x ` | y`` | Z |\n| --- | --- |')[0].headers[0].pango,
        '<tt>x ` | y</tt>');
    for (const source of ['x | y\nprose | more', '| a | b |\n| --- |', '| a | b |\n| --- | oops |']) {
        assert.deepEqual(parseMarkdownBlocks(source).map(block => block.type), ['text']);
    }
    const tooWide = Array.from({length: 13}, () => 'x').join('|');
    assert.equal(parseMarkdownBlocks(`${tooWide}\n${tooWide.replaceAll('x', '---')}`)[0].type, 'text');
});

test('provisional table rolls back and completed rows keep cell identity at the row cap', () => {
    const parser = new StreamingMarkdownParser({deferMarkupThresholdChars: 1024});
    const header = `${'x'.repeat(1500)}\n| a | b |\n`;
    assert.equal(parser.update(header).blocks[0].deferredFormatting, true);
    let update = parser.update(header + '|---|---|');
    assert.equal(update.confirmedCount, 0);
    assert.equal(update.blocks[1].type, 'table');
    assert.equal(parser.update(header + '|---|---|broken\n').blocks.length, 1);
    const prefix = header + '|---|---|\n| first | value |\n';
    const first = parser.update(prefix).blocks.at(-1).rows[0];
    const final = prefix + Array.from({length: MAX_TABLE_ROWS + 5}, (_, i) => `| row ${i} | value |`).join('\n');
    update = parser.update(final, {finalize: true});
    const table = update.blocks.at(-1);
    assert.equal(table.rows[0], first);
    assert.equal(table.rows.length, MAX_TABLE_ROWS);
    assert.ok(table.raw.endsWith('| row 124 | value |'));
    assert.equal(table.closed, true);
});

function createRenderer() {
    const card = {role: 'assistant', bodyBox: new St.BoxLayout()};
    const render = (text, isFinal = false) => {
        card.text = text;
        renderCardBodyIncremental(card, {
            markdownEnabled: true,
            isFinal,
            onCreateCodeCopyButton: (copy, label) => new St.Button({copy, label}),
        });
        return card.bodyBox.children;
    };
    return {card, render};
}

test('native grid wraps narrow tables, scrolls wide tables, and reuses unchanged row actors', () => {
    const {render} = createRenderer();
    const prefix = '前言\r\n| a | b |\r\n|---|---:|\r\n| kept | row |\r\n';
    const [, actor] = render(prefix + '| changing | value');
    assert.equal(actor.style_class, 'qc-table-card');
    const [bar, grid] = actor.children;
    assert.equal(bar.children[1].label, '复制表格');
    assert.equal(grid.style_class, 'qc-table-grid');
    assert.ok(grid.layout_manager instanceof Clutter.GridLayout);
    assert.equal(grid.layout_manager.columnHomogeneous, false);
    const [header, aligned, prior, , changed, unchanged] = grid.children;
    assert.equal(aligned.clutter_text.line_alignment, 2);
    assert.equal(header.clutter_text.selectable, true);
    const raw = prefix + '| changed | value |\r\n| appended | row |';
    assert.equal(render(raw)[1], actor);
    assert.equal(grid.children[0], header);
    assert.equal(grid.children[2], prior);
    assert.equal(grid.children[4], changed);
    assert.equal(changed.markup, 'changed');
    assert.equal(unchanged.markupWrites, 1);
    assert.equal(grid.children.length, 8);
    assert.equal(bar.children[1].copy(), raw.slice(raw.indexOf('|')));
    const appended = grid.children[6];
    assert.equal(render(raw + '\r\n| newer | row |', true)[1], actor);
    assert.equal(grid.children[6], appended);
    assert.equal(appended.markupWrites, 1);
    assert.equal(grid.children.length, 10);

    const [wide] = render('| a | b | c | d |\n|---|---|---|---|', true);
    const scroll = wide.children[1];
    assert.ok(scroll instanceof St.ScrollView);
    assert.equal(scroll.hscrollbar_policy, St.PolicyType.AUTOMATIC);
    assert.equal(scroll.vscrollbar_policy, St.PolicyType.NEVER);
    assert.equal(scroll.enable_mouse_scrolling, false);
    const wideGrid = scroll.children[0].children[0];
    assert.ok(wideGrid.layout_manager instanceof Clutter.GridLayout);
    assert.match(wideGrid.children[0].style_class, /qc-table-cell-wide/);

    const overCapRows = Array.from({length: MAX_TABLE_ROWS + 3}, (_, i) => `| r${i} | v |`).join('\n');
    const [cappedRowsActor] = render(`| a | b |\n|---|---|\n${overCapRows}`, true);
    assert.match(cappedRowsActor.children[0].children[0].text, new RegExp(`仅展示前 ${MAX_TABLE_ROWS} 行`));
});

test('capped previews copy the original table and code, with a separate footer', () => {
    const {render} = createRenderer();
    const table = '| A | B |\n|---|---|\n| keep | row |';
    const code = 'x'.repeat(UI_BUFFER_CAPS.maxCardStreamingBytes + 500);
    const [tableActor, codeActor, footer] = render(table + '\n\n```js\n' + code + '\n```', true);
    assert.equal(tableActor.children[0].children[1].copy(), table);
    assert.equal(codeActor.children[0].children[1].copy(), code);
    assert.match(footer.text, /UI 仅展示摘要/);
    assert.ok(!codeActor.children[1].text.includes('UI 仅展示摘要'));

    const largeTable = table + '\n| ' + code + ' | tail |';
    const [cappedTable] = render(largeTable, true);
    assert.equal(cappedTable.children[0].children[1].copy(), largeTable);
});

function createSessionIo() {
    const files = new Map();
    const reads = [];
    return {
        files, reads,
        exists: async file => files.has(file),
        readText: async file => {
            reads.push(file);
            return files.get(file) ?? '';
        },
        replaceFile: async (file, text) => files.set(file, text),
        appendLine: async (file, text) => files.set(file, (files.get(file) ?? '') + text.replace(/\n?$/, '\n')),
        listDir: async () => ['round6-session'],
        statBytes: async file => Buffer.byteLength(files.get(file) ?? ''),
    };
}

test('archive paging caches decoded records and refreshes after compaction and archived rewind', async () => {
    const io = createSessionIo();
    const store = new SessionStoreEngine('round6-session', {sessionsRootDir: '/qc6', io, maxHotMessages: 6});
    await store.load();
    const appendTurns = async (from, to) => {
        for (let n = from; n <= to; n++) {
            await store.appendMessage({id: `u-${n}`, turnId: `turn-${n}`, role: 'user', content: `Question ${n}`});
            await store.appendMessage({id: `a-${n}`, turnId: `turn-${n}`, role: 'assistant', content: `Answer ${n}`});
        }
    };
    const archiveReads = () => io.reads.filter(file => file === store.archivePath).length;
    await appendTurns(1, 6);
    io.reads.length = 0;
    const newest = await store.loadArchivedHistoryPage({limit: 1});
    const second = await store.loadArchivedHistoryPage({limit: 1, beforeArchiveOffset: newest.nextBeforeArchiveOffset});
    const third = await store.loadArchivedHistoryPage({limit: 1, beforeArchiveOffset: second.nextBeforeArchiveOffset});
    assert.equal(archiveReads(), 1);
    assert.equal(new Set([newest, second, third].map(page => page.messages[0].id)).size, 3);
    const newestId = newest.messages[0].id;
    newest.messages[0].id = 'changed by caller';
    assert.equal((await store.loadArchivedHistoryPage({limit: 1})).messages[0].id, newestId);
    assert.equal(archiveReads(), 1);
    await Promise.all([
        store.loadArchivedHistoryPage({includeRewound: true}),
        store.loadArchivedHistoryPage({includeRewound: true, limit: 1}),
    ]);
    assert.equal(archiveReads(), 2);
    await appendTurns(7, 10);
    io.reads.length = 0;
    const afterCompaction = await store.loadArchivedHistoryPage();
    assert.ok(afterCompaction.totalArchivedCount > newest.totalArchivedCount);
    assert.equal(archiveReads(), 1);
    const rewind = store.rewindFromUserMessage('u-2', {archiveRemoved: true});
    assert.equal(rewind.ok, true);
    assert.equal((await rewind.writePromise).ok, true);
    io.reads.length = 0;
    assert.deepEqual((await store.loadArchivedHistoryPage()).messages.map(m => m.id), ['u-1', 'a-1']);
    assert.equal(archiveReads(), 1);
    store.release();
    await store.loadArchivedHistoryPage();
    assert.equal(archiveReads(), 2);

    io.reads.length = 0;
    const [listed] = await inspectSessionsWithIo('/qc6', io, {metadataOnly: true});
    assert.deepEqual(io.reads, [store.metaPath]);
    assert.equal(listed.messageCount, 2);
    assert.equal(listed.preview, 'Question 1');
    assert.ok(listed.totalBytes > await io.statBytes(store.metaPath));
    io.reads.length = 0;
    await inspectSessionsWithIo('/qc6', io);
    assert.ok(io.reads.includes(store.archivePath));
    const oldMeta = JSON.parse(io.files.get(store.metaPath));
    delete oldMeta.preview;
    io.files.set(store.metaPath, JSON.stringify(oldMeta));
    io.reads.length = 0;
    assert.equal((await inspectSessionsWithIo('/qc6', io, {metadataOnly: true}))[0].preview, 'Question 1');
    assert.ok(io.reads.includes(store.archivePath));
});

test('truncation accounts for notice overhead and rejects tiny budgets', () => {
    for (const text of ['z'.repeat(500), '中文🙂'.repeat(200)]) {
        for (const contextWindowTokens of [8, 32, 64, 70, 90, 128]) {
            for (const maxPromptChars of [1, 27, 45, 80]) {
                const result = preparePromptWithinBudget(text, {contextWindowTokens, maxPromptChars, allowTruncate: true});
                if (result.ok) {
                    assert.ok(result.estimatedTokens <= result.availableInputTokens);
                    assert.ok(result.promptText.length <= maxPromptChars);
                    assert.equal(result.promptText.isWellFormed(), true);
                    assert.equal(result.truncated, true);
                } else assert.equal(result.rejected, true);
            }
        }
    }
    assert.equal(preparePromptWithinBudget('A'.repeat(500), {
        contextWindowTokens: 64, systemPrompt: '文'.repeat(80), allowTruncate: true,
    }).rejected, true);
    assert.equal(preparePromptWithinBudget('A'.repeat(500), {
        contextWindowTokens: 128, maxPromptChars: 80, allowTruncate: true,
    }).ok, true);
});

test('DSH catalog load and peek isolate distinct executables', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qc-round6-dsh-'));
    t.after(() => fs.rm(dir, {recursive: true, force: true}));
    const first = path.join(dir, 'first');
    const second = path.join(dir, 'second');
    for (const [file, model] of [[first, 'model-first'], [second, 'model-second']]) {
        await fs.writeFile(file, `#!/bin/sh\nprintf '%s\\n' '- id: agent-default-model' '  config:' '    provider: deepseek-official' '    model: ${model}'\n`,
            {mode: 0o700});
    }
    assert.equal((await loadLocalBackendCatalogAsync('dsh', {dshPath: first})).defaultModelId, 'model-first');
    assert.equal(peekCachedBackendCatalog('dsh', {dshPath: second}).fromCache, false);
    assert.equal((await loadLocalBackendCatalogAsync('dsh', {dshPath: second})).defaultModelId, 'model-second');
    assert.equal(peekCachedBackendCatalog('dsh', {dshPath: ` ${dir}/./first `}).defaultModelId, 'model-first');
    assert.equal(peekCachedBackendCatalog('dsh', {dshPath: second}).defaultModelId, 'model-second');
});

test('line helpers preserve preview semantics on CRLF and large input', () => {
    assert.equal(countLines('a\r\nb\n'), 3);
    assert.equal(extractFirstNonEmptyLine('\r\n\n  第一句  \r\n next'), '第一句');
    assert.equal(sliceFirstLines('first\r\nsecond\nthird', 2), 'first\r\nsecond');
    assert.equal(buildAttachmentPreview('a\nb\nc', 2, 20), 'a\nb\n…（共 3 行）');
    assert.equal(buildAttachmentPreview('a'.repeat(500_000) + '\nend', 4, 5), 'aaaaa…');
});

test('superseded probe cannot apply stale availability; concurrent menu opens share one scan', async () => {
    const source = (await fs.readFile(new URL('../extension.js', import.meta.url), 'utf8'))
        .replace(/^import [\s\S]*? from ['"][^'"]+['"];$/gm, '')
        .replace('export default class ', 'return class ');
    const probes = [];
    let resolveScan;
    let scans = 0;
    const Extension = new Function('Extension', 'detectBackendSelectionAsync', 'listStoredSessionsAsync',
        'resolvePreviousSessionId', 'planSessionRetentionCleanup', source)(
        class {}, () => new Promise(resolve => probes.push(resolve)), options => {
            assert.equal(options.metadataOnly, true);
            scans++;
            return new Promise(resolve => { resolveScan = resolve; });
        }, () => '', () => ({}));
    const extension = new Extension();
    let renders = 0;
    Object.assign(extension, {
        _enabled: true,
        _lifecycleGeneration: 1,
        _getSettingString: () => '',
        _getSettingInt: () => 10,
        _isSessionUnlockedAndAlive: () => true,
        _updateLocalRouteSuggestion() {},
        _panel: {isSessionMenuOpen: true, renderSessionMenuState() { renders++; }},
    });
    extension._availabilityProbe = {cancel() {}};
    const stale = extension._refreshAvailableBackendsAsync();
    const current = extension._refreshAvailableBackendsAsync();
    [false, true, false].forEach((available, i) => probes[i + 3]({available}));
    await current;
    [true, false, false].forEach((available, i) => probes[i]({available}));
    await stale;
    assert.deepEqual([...extension._cachedAvailableBackends], ['codex']);

    const first = extension._refreshSessionMenuState();
    const second = extension._refreshSessionMenuState();
    assert.equal(scans, 1);
    resolveScan([]);
    await Promise.all([first, second]);
    assert.equal(renders, 1);

    const scanPromises = [];
    const pendingResolvers = [];
    extension._panel.isSessionMenuOpen = true;
    const origList = list => list;
    const Extension2 = new Function('Extension', 'detectBackendSelectionAsync', 'listStoredSessionsAsync',
        'resolvePreviousSessionId', 'planSessionRetentionCleanup', source)(
        class {}, () => Promise.resolve({available: false}), options => new Promise(resolve => {
            scanPromises.push(options);
            pendingResolvers.push(resolve);
        }), () => '', () => ({}));
    const ext2 = new Extension2();
    let renders2 = 0;
    Object.assign(ext2, {
        _enabled: true,
        _lifecycleGeneration: 1,
        _getSettingString: () => '',
        _getSettingInt: () => 10,
        _isSessionUnlockedAndAlive: () => true,
        _updateLocalRouteSuggestion() {},
        _panel: {isSessionMenuOpen: true, renderSessionMenuState() { renders2++; }},
    });
    const scanA = ext2._refreshSessionMenuState();
    assert.equal(scanPromises.length, 1);
    ext2._invalidateSessionMenuScan();
    const scanB = ext2._refreshSessionMenuState();
    assert.equal(scanPromises.length, 2);
    pendingResolvers[0]([{sessionId: 'stale'}]);
    await scanA;
    assert.equal(renders2, 0);
    pendingResolvers[1]([{sessionId: 'fresh'}]);
    await scanB;
    assert.equal(renders2, 1);
    void origList;
});

test('undoLastRewind restores archive.jsonl, includeRewound includes rewound records, and stale metadata fallback does not double count', async () => {
    const io = createSessionIo();
    io.listDir = async () => ['rewind-session'];
    const store = new SessionStoreEngine('rewind-session', {sessionsRootDir: '/qc6-rewind', io, maxHotMessages: 6});
    await store.load();
    for (let n = 1; n <= 8; n++) {
        await store.appendMessage({id: `u-${n}`, turnId: `turn-${n}`, role: 'user', content: `Q${n}`});
        await store.appendMessage({id: `a-${n}`, turnId: `turn-${n}`, role: 'assistant', content: `A${n}`});
    }
    const beforeRewind = await store.loadArchivedHistoryPage();
    assert.equal(beforeRewind.messages.length, 12);

    const rewind = store.rewindFromUserMessage('u-2', {archiveRemoved: true});
    assert.equal(rewind.ok, true);
    assert.equal((await rewind.writePromise).ok, true);

    const withoutRewound = await store.loadArchivedHistoryPage({includeRewound: false});
    assert.equal(withoutRewound.messages.length, 2);

    const withRewound = await store.loadArchivedHistoryPage({includeRewound: true});
    assert.equal(withRewound.messages.length, 16);
    assert.ok(withRewound.messages.some(m => m.id === 'u-8'));

    const undo = store.undoLastRewind();
    assert.equal(undo.ok, true);
    assert.equal((await undo.writePromise).ok, true);

    const restored = await store.loadArchivedHistoryPage();
    assert.deepEqual(restored.messages.map(m => m.id), beforeRewind.messages.map(m => m.id));

    const metaObj = JSON.parse(io.files.get(store.metaPath));
    metaObj.hotMessageCount = 0;
    metaObj.archivedMessageCount = 0;
    io.files.set(store.metaPath, JSON.stringify(metaObj));
    const fullListed = await inspectSessionsWithIo('/qc6-rewind', io, {metadataOnly: false});
    const fallbackListed = await inspectSessionsWithIo('/qc6-rewind', io, {metadataOnly: true});
    assert.equal(fallbackListed[0].totalBytes, fullListed[0].totalBytes);
    assert.equal(fallbackListed[0].messageCount, 16);
});

test('buildBudgetedContextMessages throws instead of returning oversized original text when truncation cannot fit', () => {
    assert.throws(() => buildBudgetedContextMessages([
        {role: 'user', content: 'A'.repeat(500)},
    ], {
        contextWindowTokens: 64,
        systemPrompt: '文'.repeat(80),
    }), /预算不足|超过|上限/);
});

test('markdown renderer tracks prevConfirmedCount and preserves copy accuracy after block index updates', () => {
    const {card, render} = createRenderer();
    render('| H1 | H2 |\n|---|---|\n| c1 | c2 |', false);
    assert.equal(card.renderState.prevConfirmedCount, 0);
    const bigPad = '\n| tail | ' + 'z'.repeat(UI_BUFFER_CAPS.maxCardStreamingBytes + 400) + ' |';
    const actors = render('Intro paragraph\n\n| H1 | H2 |\n|---|---|\n| c1 | c2 |' + bigPad, true);
    assert.equal(actors.length, 3);
    assert.equal(card.renderState.frozenEntries.length, 1);
    assert.equal(card.renderState.tailEntry.blockIndex, 1);
    assert.equal(actors[1].children[0].children[1].copy(), '| H1 | H2 |\n|---|---|\n| c1 | c2 |' + bigPad);
});
