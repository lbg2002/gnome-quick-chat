// Run with a private GTK display server and GSETTINGS_BACKEND=memory.
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import {compactNameCombo, compactPreferenceRow} from '../ui/preferencesLayout.js';

Adw.init();
const longName = '超长模型与服务商名称'.repeat(60) + '-long-provider-model-id'.repeat(60);
const longBackend = '自动检测 (ZCode → Codex → DSH → OpenAI API · 支持超长中文说明不截断显示)';
const longSubtitle = '使用相同的设置测试中文副标题和连续的标识符。'.repeat(40);
const requestedWidth = 540;
const window = new Adw.PreferencesWindow({default_width: requestedWidth, default_height: 550});
const page = new Adw.PreferencesPage({title: '界面与权限'});
const group = new Adw.PreferencesGroup({title: '模型与后端'});
const action = new Adw.ActionRow({title: '标题', subtitle: '说明'});
const expander = new Adw.ExpanderRow({title: '标题', subtitle: '说明', expanded: true});
const entry = new Adw.EntryRow({title: '手动填写模型', text: '模型'});
const combo = new Adw.ComboRow({title: '选择 Provider', model: Gtk.StringList.new(['服务商'])});
const backendCombo = new Adw.ComboRow({title: '运行模式', model: Gtk.StringList.new(['自动'])});
const switchRow = new Adw.SwitchRow({title: '标题', subtitle: '说明'});
const spinRow = new Adw.SpinRow({
    title: '面板宽度',
    subtitle: '说明',
    adjustment: new Gtk.Adjustment({lower: 340, upper: 680, step_increment: 10}),
});
for (const row of [action, expander, entry, combo, backendCombo, switchRow, spinRow]) {
    compactPreferenceRow(row);
}
compactNameCombo(combo);
compactNameCombo(backendCombo);
expander.add_row(entry);
group.add(action);
group.add(expander);
group.add(combo);
group.add(backendCombo);
group.add(switchRow);
group.add(spinRow);
page.add(group);
window.add(page);
window.present();

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function *widgets(widget) {
    yield widget;
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
        yield* widgets(child);
    }
}

function waitForLayout() {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

try {
    // X11 client-side decorations can consume part of the requested width.
    // Compare the same mapped window before and after replacing its content.
    await waitForLayout();
    const shortWidth = window.get_width();
    assert(window.get_mapped() && shortWidth > 0 && shortWidth <= requestedWidth,
        `invalid short fixture: requested ${requestedWidth}, allocated ${shortWidth}`);
    for (const row of [action, expander, switchRow, spinRow]) {
        row.title = row === spinRow ? '面板宽度与中文长标题测试'.repeat(6) : longName;
        row.subtitle = longSubtitle;
    }
    entry.text = longName;
    combo.model = Gtk.StringList.new([longName]);
    backendCombo.model = Gtk.StringList.new([longBackend]);
    await waitForLayout();
    const longWidth = window.get_width();
    assert(window.get_mapped() && longWidth > 0 && longWidth <= shortWidth,
        `test window expanded for the long text: short ${shortWidth}, long ${longWidth}`);
    for (const row of [action, expander, entry, combo, backendCombo, switchRow, spinRow]) {
        const [min] = row.measure(Gtk.Orientation.HORIZONTAL, -1);
        assert(min <= 480 && row.get_width() > 0 && row.get_width() <= longWidth,
            `row exceeds the width budget: minimum ${min}, allocated ${row.get_width()}`);
    }
    for (const [kind, row] of Object.entries({action, expander, switchRow, spinRow})) {
        print(`${kind}: title-lines=${row.get_title_lines()}, subtitle-lines=${row.get_subtitle_lines()}`);
    }
    assert(action.get_title_lines() === 0 && expander.get_title_lines() === 0, 'titles can wrap');
    assert(action.get_subtitle_lines() === 0 && expander.get_subtitle_lines() === 0, 'subtitles can wrap');
    assert(switchRow.get_title_lines() === 0 && switchRow.get_subtitle_lines() === 0, 'switch row wraps');
    assert(spinRow.get_title_lines() === 0 && spinRow.get_subtitle_lines() === 0, 'spin row wraps');
    for (const [row, expected] of [[combo, longName], [backendCombo, longBackend]]) {
        const label = [...widgets(row)].find(widget => widget instanceof Gtk.Label &&
            widget.label === expected && widget.get_mapped());
        assert(label?.wrap && label.wrap_mode === Pango.WrapMode.WORD_CHAR, 'selected combo item wraps');
        assert(!label.get_layout().is_ellipsized(), 'long selected name remains visible');
        assert(label.tooltip_text === expected, 'full model name should remain available');
    }
    assert(entry.text === longName, 'editable value was altered');
    print(`GTK/Adw layout passed: requested ${requestedWidth} px, short ${shortWidth} px, long ${longWidth} px.`);
} finally {
    window.destroy();
}
