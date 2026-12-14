import test from 'node:test';
import assert from 'node:assert/strict';
import {registerGiMocks} from './helpers/giMockLoader.js';

registerGiMocks();
const St = (await import('gi://St')).default;
const {ChatPanelView} = await import('../ui/chatPanel.js');
const {MessageCardFactory} = await import('../ui/messageCard.js');
const {renderCardBodyIncremental} = await import('../ui/markdownRenderer.js');

function render(card, text) {
    card.text = text;
    renderCardBodyIncremental(card, {
        markdownEnabled: true, isFinal: true,
        onCreateCodeCopyButton: copy => new St.Button({copy}),
    });
    return card.bodyBox.children[0];
}

test('a 12 x 120 table uses at most 72 grid labels; paging reuses cells and copies the full source', () => {
    const row = v => '|' + (v + '|').repeat(12);
    const text = [row('col'), row('---'), ...Array.from({length: 120}, (_, i) => row('r' + i))].join('\n');
    const card = {role: 'assistant', bodyBox: new St.BoxLayout()};
    const table = render(card, text);
    const [title, copy, back, next] = table.children[0].children;
    const labels = table.children[1].children[0].children[0].children;
    assert.equal(labels.length, 72);
    const cell = labels[12];
    assert.equal(cell.markup, 'r0');
    assert.equal(back.reactive, false);
    for (let i = 0; i < 23; i++) next.clicked();
    assert.equal(next.reactive, false);
    assert.equal(labels[12], cell);
    assert.equal(cell.markup, 'r115');
    assert.equal(labels.at(-1).markup, 'r119');
    assert.match(title.text, /24\/24/);
    assert.equal(copy.copy(), text);
    back.clicked();
    assert.equal(cell.markup, 'r110');
    const smaller = render(card, [row('col'), row('---'), row('new')].join('\n'));
    assert.equal(smaller.children[1].children[0].children[0].children.length, 24);
});

test('dense table answers use a bounded source preview; replacement restores rich content', () => {
    const card = {role: 'assistant', bodyBox: new St.BoxLayout()};
    const small = '| a | b |\n|---|---|\n| x | y |';
    const text = Array(8).fill(small).join('\n\n');
    const label = render(card, text);
    assert.equal(label.text, text);
    assert.equal(card.bodyBox.children.length, 1);
    assert.equal(render(card, text + '\nmore'), label);
    assert.equal(render(card, small).style_class, 'qc-table-card');
});

function fixture() {
    const timers = new Map();
    let id = 0;
    let visible = true;
    const isChatVisible = () => visible;
    const factory = new MessageCardFactory({
        isChatVisible, isMarkdownEnabled: () => true, isCardStreaming: () => false,
        tracePanel: {updateCardActivity() {}},
    });
    const panel = new ChatPanelView({
        isChatVisible, cardFactory: factory,
        scheduleTimeout(ms, fn) { timers.set(++id, {ms, fn}); return id; },
        clearTimer: key => timers.delete(key),
    });
    Object.assign(panel, {
        messagesBox: new St.BoxLayout(),
        syncHistoryWindowButtons() {}, syncApprovalScrollVisibility() {}, updateAiTabBadge() {},
        scrollBottom() {}, setMemoryReceipt() {}, updateJumpBottomVisibility() {},
    });
    const tick = () => {
        for (const [key, {fn}] of [...timers]) if (timers.delete(key)) fn();
    };
    return {timers, panel, tick, show(v) { visible = v; }};
}
const messages = count => Array.from({length: count}, (_, i) =>
    ({id: 'm' + i, role: 'assistant', text: 'message ' + i}));

test('real history card bodies render newest first, pause on hide and never repaint a replaced session', () => {
    const {timers, panel, tick, show} = fixture();
    panel.renderInitialHistory(messages(24));
    assert.equal(panel.mountedCards.length, 24);
    const ready = () => panel.mountedCards.filter(c => c.bodyBox.children.length).length;
    assert.ok(ready() > 0 && ready() <= 2);
    assert.equal(panel.mountedCards.at(-1).bodyBox.children[0].markup, 'message 23');
    const old = [...timers.values()][0];
    assert.equal(old.ms, 16);
    show(false);
    panel.hideChatWork();
    assert.equal(timers.size, 0);
    const before = ready();
    old.fn();
    assert.equal(ready(), before);
    show(true);
    panel.flushPendingBackgroundWork();
    assert.ok(ready() > before && ready() <= before + 2);
    for (let n = 0; n < 24 && timers.size; n++) {
        const prior = ready();
        tick();
        assert.ok(ready() - prior <= 2);
    }
    assert.equal(ready(), 24);
    const live = panel.mountedCards[0];
    panel._getLiveCard = () => live;
    panel.rerenderAllMessages();
    assert.ok(live.renderState);
    assert.equal(panel.mountedCards[1].historyBodyPending, true);
    const stale = [...timers.values()][0];
    panel.renderInitialHistory(messages(1));
    assert.equal(timers.size, 0);
    stale.fn();
    assert.equal(ready(), 1);
    assert.equal(panel.mountedCards.length, 1);
});

test('prepend follows the prior anchor while bodies arrive but gives control back on manual scroll', async () => {
    const {panel, timers, tick} = fixture();
    panel.messagesBox.insert_child_at_index = function (actor, index) {
        this.children.splice(index, 0, actor);
        actor.parent = this;
    };
    const adj = {value: 5, lower: 0, upper: 120};
    panel.scroll = {vadjustment: adj};
    panel.renderInitialHistory(messages(60));
    for (let i = 0; i < 24 && timers.size; i++) tick();
    const anchor = panel.mountedCards[0].box;
    let top = 0;
    anchor.get_allocation_box = () => ({y1: top});
    await panel.prependOlderHistoryBatch();
    top = 25;
    tick();
    assert.equal(adj.value, 30);
    top = 50;
    tick();
    assert.equal(adj.value, 55);
    adj.value = 14;
    top = 90;
    tick();
    assert.equal(adj.value, 14);
    assert.equal(panel._prependScrollTimerId, 0);
    panel.hideChatWork();
    assert.equal(timers.size, 0);
});

test('older history cannot evict a protected live reply or overflow the mounted window', () => {
    const {panel} = fixture();
    const win = panel.historyWindow;
    const {initialSlice} = win.reset(messages(80));
    win.registerMountedInitialCards(initialSlice.map(m => ({messageId: m.id})));
    const protectedCard = win.mountedCards.at(-1);
    const plan = win.planPrependOlderBatch({protectedCard});
    win.commitPrependedBatch(plan.slice.map(m => ({messageId: m.id})), plan.newWindowStart, plan.evictBottomCount);
    assert.equal(win.mountedCards.length, 48);
    assert.equal(win.mountedCards.at(-1), protectedCard);
    assert.equal(win.planPrependOlderBatch({protectedCard}).slice.length, 0);
    const partial = win.planPrependOlderBatch({protectedCard: win.mountedCards.at(-3)});
    assert.equal(partial.slice.length, 2);
    assert.equal(partial.evictBottomCount, 2);
    assert.equal(win.planPrependOlderBatch().slice.length, 24);
});
