import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {parseMarkdownBlocks, StreamingMarkdownParser} from '../core/markdownStreamParser.js';
import {updateDisplayPreview, UI_BUFFER_CAPS} from '../core/renderScheduler.js';

const V = Clutter.Orientation.VERTICAL;
const H = Clutter.Orientation.HORIZONTAL;

// Bound the live grid independently of the parser's 120-row copy window.
const TABLE_PAGE_CELLS = 72;
const MAX_RICH_BLOCKS = 64;
const MAX_RICH_TABLES = 4;
const MAX_CODE_BLOCK_DISPLAY_CHARS = 32768;

export function createWrapLabel(text, styleClass, selectable = true) {
    const label = new St.Label({
        text: text ?? '',
        style_class: styleClass,
        x_expand: true,
        x_align: Clutter.ActorAlign.FILL,
    });
    const ct = label.clutter_text;
    ct.line_wrap = true;
    ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    ct.ellipsize = Pango.EllipsizeMode.NONE;
    ct.selectable = selectable;
    return label;
}

export function setLabelMarkupSafe(label, pangoMarkup, fallbackPlainText) {
    applyLabelMarkup(label, pangoMarkup, fallbackPlainText, false);
}

// The Markdown parser escapes user text and emits only fixed tags. Its inline
// formatting passes can still produce overlapping tags on ambiguous input.
function hasBalancedMarkdownTags(markup) {
    const tags = /&(amp|lt|gt|quot);|<(\/?)(b|i|u|s|tt|small)>|[<&\0]/g;
    const open = [];
    for (let match; (match = tags.exec(markup)); ) {
        if (match[1]) continue;
        if (!match[3]) return false;
        if (!match[2]) open.push(match[3]);
        else if (open.pop() !== match[3]) return false;
    }
    return open.length === 0;
}

function applyLabelMarkup(label, pangoMarkup, fallbackPlainText, fromMarkdown) {
    const nextMarkup = String(pangoMarkup ?? '').toWellFormed();
    const nextPlain = String(fallbackPlainText ?? '').toWellFormed();
    if (label._lastMarkup === nextMarkup && label._lastPlainText === nextPlain) return;
    label._lastMarkup = nextMarkup;
    label._lastPlainText = nextPlain;

    const ct = label.clutter_text;
    try {
        // Clutter logs malformed markup without throwing. Parser output uses
        // only the known tags and escaped entities, so it needs no Pango preflight.
        const valid = fromMarkdown ? hasBalancedMarkdownTags(nextMarkup)
            : !nextMarkup.includes('\0') && Pango.parse_markup(nextMarkup, -1, '\0')[0];
        if (valid) {
            ct.set_markup(nextMarkup);
            return;
        }
    } catch (_) {
        // Pango raises GLib.MarkupError for malformed input.
    }
    ct.use_markup = false;
    label.text = nextPlain.replace(/\0/g, '\uFFFD');
}

function matchesBlock(entry, block) {
    if (block.type === 'table') {
        return entry.type === 'table' && entry.rawText === block.raw &&
            entry.tableBlock.rows.length === block.rows.length &&
            (entry.tableBlock.truncatedRows || 0) === (block.truncatedRows || 0);
    }
    const content = block.type === 'code' ? block.code || '' : block.pango ?? '';
    return entry.type === block.type && entry.contentLen === content.length &&
        entry.lang === (block.lang || '') && entry.contentRef === content &&
        (block.type === 'code' || entry.rawText === block.raw);
}

function rememberBlock(entry, block) {
    if (block.type === 'table') {
        entry.rawText = block.raw;
        entry.tableBlock = block;
        return entry;
    }
    entry.contentRef = block.type === 'code' ? block.code || '' : block.pango ?? '';
    entry.contentLen = entry.contentRef.length;
    entry.lang = block.lang || '';
    entry.rawText = block.raw;
    return entry;
}

function formatCodeForDisplay(rawCode, expanded = false) {
    const str = String(rawCode || '');
    if (!str) return ' ';
    const truncated = !expanded && str.length > MAX_CODE_BLOCK_DISPLAY_CHARS;
    const display = (truncated ? str.slice(0, MAX_CODE_BLOCK_DISPLAY_CHARS) : str)
        .toWellFormed().replace(/\0/g, '\uFFFD');
    if (!truncated) return display;
    return `${display}\n… [代码较长共 ${str.length} 字符，点击右上角「复制代码」可获取完整无损源码]`;
}

function updateTableGrid(entry, block) {
    const count = block.headers.length;
    const pageSize = Math.min(16, Math.floor(TABLE_PAGE_CELLS / count) - 1);
    const pages = Math.max(1, Math.ceil(block.rows.length / pageSize));
    const page = entry.page = Math.min(entry.page ?? 0, pages - 1);
    const start = page * pageSize;
    const rows = block.rows.slice(start, start + pageSize);
    const previous = entry.visibleTable;
    entry.visibleTable = {headers: block.headers, alignments: block.alignments, rows};
    if (pages > 1 && !entry.pager) {
        const button = (label, accessible, delta) => {
            const btn = new St.Button({
                label, accessible_name: accessible, style_class: 'qc-copy-btn',
                can_focus: true, reactive: true,
            });
            btn.connect('clicked', () => {
                entry.page = Math.max(0, entry.page + delta);
                updateTableGrid(entry, entry.tableBlock);
            });
            entry.header.add_child(btn);
            return btn;
        };
        entry.pager = [button('‹', '表格上一页', -1), button('›', '表格下一页', 1)];
    }
    if (entry.pager) {
        for (const btn of entry.pager) btn.visible = pages > 1;
        entry.pager[0].reactive = entry.pager[0].can_focus = page > 0;
        entry.pager[1].reactive = entry.pager[1].can_focus = page < pages - 1;
    }
    const wide = count >= 4;
    const sameSchema = previous && previous.headers.length === count &&
        previous.alignments.every((alignment, col) => alignment === block.alignments[col]);
    const pageTitle = pages > 1 ? `表格 · ${page + 1}/${pages}` : `表格 · ${count} 列`;
    const titleText = block.truncatedRows > 0
        ? `${pageTitle}（仅展示前 ${block.rows.length} 行，完整内容请复制）`
        : pageTitle;
    if (entry.title.text !== titleText) {
        entry.title.text = titleText;
    }
    if (!sameSchema) {
        entry.gridContainer?.destroy();
        entry.cellActors = [];
        entry.gridLayout = new Clutter.GridLayout();
        entry.gridLayout.set_column_spacing(0);
        entry.gridLayout.set_row_spacing(0);
        entry.gridLayout.set_column_homogeneous(false);
        const grid = new St.Widget({
            style_class: 'qc-table-grid',
            layout_manager: entry.gridLayout,
            x_expand: true,
        });
        entry.gridContainer = grid;
        if (wide) {
            entry.gridContainer = new St.ScrollView({
                style_class: 'qc-table-scroll',
                hscrollbar_policy: St.PolicyType.AUTOMATIC,
                vscrollbar_policy: St.PolicyType.NEVER,
                overlay_scrollbars: true,
                enable_mouse_scrolling: false,
                x_expand: true,
            });
            const viewport = new St.BoxLayout({orientation: V, x_expand: true});
            viewport.add_child(grid);
            entry.gridContainer.set_child(viewport);
        }
        entry.actor.add_child(entry.gridContainer);
    }

    while (entry.cellActors.length > rows.length + 1) {
        for (const actor of entry.cellActors.pop()) actor.destroy();
    }
    const updateRow = (cells, oldCells, row) => {
        if (cells === oldCells) return;
        const actors = entry.cellActors[row] ?? [];
        const rowClass = row === 0 ? 'qc-table-header-cell'
            : (row % 2 === 0 ? 'qc-table-row-even' : 'qc-table-row-odd');
        for (let col = 0; col < count; col++) {
            let label = actors[col];
            if (!label) {
                const align = block.alignments[col];
                label = createWrapLabel('', `qc-table-cell ${rowClass} qc-align-${align}${wide ? ' qc-table-cell-wide' : ''}`);
                label.clutter_text.line_alignment = {
                    left: Pango.Alignment.LEFT,
                    center: Pango.Alignment.CENTER,
                    right: Pango.Alignment.RIGHT,
                }[align];
                entry.gridLayout.attach(label, col, row, 1, 1);
                actors[col] = label;
            }
            const {raw, pango} = cells[col];
            if (!oldCells || raw !== oldCells[col].raw || pango !== oldCells[col].pango) {
                applyLabelMarkup(label, pango, raw, true);
            }
        }
        entry.cellActors[row] = actors;
    };
    updateRow(block.headers, sameSchema ? previous.headers : null, 0);
    // Bounded to one page; unchanged row objects return immediately.
    for (let row = 0; row < rows.length; row++) {
        updateRow(rows[row], sameSchema ? previous.rows[row] : null, row + 1);
    }
}

function createTableEntry(block, onCreateCopyButton, readSource) {
    const actor = new St.BoxLayout({orientation: V, style_class: 'qc-table-card', x_expand: true});
    const header = new St.BoxLayout({orientation: H, style_class: 'qc-table-header'});
    const title = new St.Label({
        style_class: 'qc-table-title',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    const entry = {type: 'table', actor, title, header};
    header.add_child(title);
    header.add_child(onCreateCopyButton(() => readSource(entry, entry.rawText), '复制表格', '复制 Markdown 表格'));
    actor.add_child(header);
    updateTableGrid(entry, block);
    return rememberBlock(entry, block);
}

function createBlockEntry(block, onCreateCopyButton, codeExpanded, readSource) {
    if (block.type === 'table') return createTableEntry(block, onCreateCopyButton, readSource);
    if (block.type === 'code') {
        const codeCard = new St.BoxLayout({
            orientation: V,
            style_class: 'qc-code-block',
            x_expand: true,
        });
        const codeHeader = new St.BoxLayout({
            orientation: H,
            style_class: 'qc-code-header',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const langLabel = new St.Label({
            text: block.lang || 'code',
            style_class: 'qc-code-lang',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        langLabel.clutter_text.line_wrap = false;
        langLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        codeHeader.add_child(langLabel);

        const entry = {
            type: 'code',
            get codeValue() { return readSource(this, this.contentRef); },
            actor: codeCard,
            langLabel,
            textLabel: null,
        };

        const copyBtn = onCreateCopyButton(() => entry.codeValue);
        codeHeader.add_child(copyBtn);
        codeCard.add_child(codeHeader);

        const codeBody = createWrapLabel(formatCodeForDisplay(block.code, codeExpanded), 'qc-code-text', true);
        // St does not apply CSS line-height to Clutter.Text.
        const attributes = new Pango.AttrList();
        attributes.insert(Pango.attr_line_height_new(1.45));
        codeBody.clutter_text.set_attributes(attributes);
        codeCard.add_child(codeBody);
        entry.textLabel = codeBody;
        entry.codeExpanded = codeExpanded;
        return rememberBlock(entry, block);
    }

    const lbl = createWrapLabel('', 'qc-message-text', true);
    applyLabelMarkup(lbl, block.pango, block.raw, true);
    return rememberBlock({
        type: 'text',
        actor: lbl,
        textLabel: lbl,
    }, block);
}

function updateBlockEntryInPlace(entry, block, codeExpanded = false) {
    if (matchesBlock(entry, block) && (block.type !== 'code' || entry.codeExpanded === codeExpanded)) return;
    if (block.type === 'table') {
        updateTableGrid(entry, block);
        rememberBlock(entry, block);
        return;
    }
    rememberBlock(entry, block);
    if (block.type === 'code') {
        const nextLang = block.lang || 'code';
        if (entry.langLabel.text !== nextLang) {
            entry.langLabel.text = nextLang;
        }
        entry.codeExpanded = codeExpanded;
        const nextCodeDisplay = formatCodeForDisplay(block.code, codeExpanded);
        if (entry.textLabel.text !== nextCodeDisplay) {
            entry.textLabel.text = nextCodeDisplay;
        }
    } else {
        applyLabelMarkup(entry.textLabel, block.pango, block.raw, true);
    }
}

/**
 * True Incremental Streaming Markdown & Plaintext card body renderer (Stage D1):
 * - Uses per-card `StreamingMarkdownParser` so streaming deltas parse ONLY new characters/lines,
 *   never re-parsing earlier confirmed blocks or re-scanning frozen blocks!
 * - Re-parses cleanly on `text_replace` (`parsed.replaced === true`) and finalizes deferred markup on `isFinal`.
 * - Preserves copyable text (`selectable = true`) and unmodified `entry.codeValue` on code copy buttons.
 */
export function renderCardBodyIncremental(card, {
    markdownEnabled,
    placeholderText,
    onCreateCodeCopyButton,
    isFinal = false,
}) {
    const {bodyBox, role} = card;
    const rawText = card.text || '';

    if (!card.renderState) {
        card.renderState = {
            mode: '',
            placeholderLabel: null,
            plainLabel: null,
            frozenEntries: [],
            tailEntry: null,
            prevConfirmedCount: 0,
            streamParser: new StreamingMarkdownParser(),
        };
    }
    const st = card.renderState;
    if (!st.streamParser) {
        st.streamParser = new StreamingMarkdownParser();
    }

    const resetBody = newMode => {
        bodyBox.destroy_all_children();
        st.mode = newMode;
        st.placeholderLabel = null;
        st.plainLabel = null;
        st.noticeLabel = null;
        st.frozenEntries = [];
        st.tailEntry = null;
        st.prevConfirmedCount = 0;
        st.streamParser.reset();
        st.parsedPreview = null;
    };

    // 1. Empty / Placeholder state
    if (!rawText) {
        if (st.mode !== 'placeholder' || !st.placeholderLabel) {
            resetBody('placeholder');
            st.placeholderLabel = createWrapLabel(placeholderText || '…', 'qc-message-text', true);
            bodyBox.add_child(st.placeholderLabel);
        } else if (st.placeholderLabel.text !== placeholderText) {
            st.placeholderLabel.text = placeholderText;
        }
        return;
    }

    const cappedDisplay = updateDisplayPreview(st.previewBytes ??= {}, rawText,
        UI_BUFFER_CAPS.maxCardStreamingBytes, Boolean(card.uiBodyExpanded));
    const {sourcePreview: source, notice} = cappedDisplay;
    const updateNotice = () => {
        if (notice && !st.noticeLabel) {
            st.noticeLabel = createWrapLabel(notice, 'qc-message-text');
            bodyBox.add_child(st.noticeLabel);
        } else if (notice && st.noticeLabel.text !== notice) {
            st.noticeLabel.text = notice;
        } else if (!notice && st.noticeLabel) {
            st.noticeLabel.destroy();
            st.noticeLabel = null;
        }
    };
    const renderPlainDisplay = () => {
        if (st.mode !== 'plain' || !st.plainLabel || st.plainSource !== source) {
            const display = source.toWellFormed().replace(/\0/g, '\uFFFD');
            if (st.mode !== 'plain' || !st.plainLabel) {
                resetBody('plain');
                st.plainLabel = createWrapLabel(display, 'qc-message-text', true);
                bodyBox.add_child(st.plainLabel);
            } else if (st.plainLabel.text !== display) {
                st.plainLabel.text = display;
            }
            st.plainSource = source;
        }
        updateNotice();
    };

    // 2. Plaintext mode (user messages or Markdown disabled)
    if (role === 'user' || !markdownEnabled) {
        renderPlainDisplay();
        return;
    }

    // Once a dense preview falls back to source text, do not repeatedly
    // rebuild rich actors for each additional token. Reconsider on replace.
    if (st.denseSource && source.startsWith(st.denseSource)) {
        renderPlainDisplay();
        return;
    }
    st.denseSource = null;

    // 3. True Incremental Markdown mode
    if (st.mode !== 'markdown') {
        resetBody('markdown');
    }

    const finalize = Boolean(isFinal);
    const samePreview = st.parsedPreview && st.parsedSource === source && st.parsedFinal === finalize;
    const parsed = samePreview ? st.parsedPreview : st.streamParser.update(source, {finalize});
    st.parsedPreview = parsed;
    st.parsedSource = source;
    st.parsedFinal = finalize;
    const blocks = parsed.blocks;

    // A short answer may still contain hundreds of tiny tables or fences.
    // Keep the entire source selectable/copyable instead of allocating one
    // actor tree per block. Card-level copy still uses the original text.
    if (blocks.length > MAX_RICH_BLOCKS ||
        (blocks.length > MAX_RICH_TABLES && blocks.filter(b => b.type === 'table').length > MAX_RICH_TABLES)) {
        st.denseSource = source;
        renderPlainDisplay();
        return;
    }
    if (!blocks.length) {
        renderPlainDisplay();
        return;
    }

    st.displayTruncated = cappedDisplay.isTruncatedForUi;
    if (samePreview && st.codeExpanded === Boolean(card.uiBodyExpanded)) {
        updateNotice();
        return;
    }

    const completedCount = Math.max(0, blocks.length - 1);
    const tailBlock = blocks[blocks.length - 1];
    const codeExpanded = Boolean(card.uiBodyExpanded);
    if (!notice && st.noticeLabel) {
        st.noticeLabel.destroy();
        st.noticeLabel = null;
    }
    const addEntryActor = actor => {
        if (st.noticeLabel && typeof bodyBox.insert_child_below === 'function') {
            bodyBox.insert_child_below(actor, st.noticeLabel);
        } else {
            bodyBox.add_child(actor);
        }
    };
    const readSource = (entry, preview) => {
        if (!st.displayTruncated) return preview;
        // The preview parser sees only source text, so the footer cannot
        // terminate a block or change its index.
        const source = parseMarkdownBlocks(card.text)[entry.blockIndex];
        if (source?.type !== entry.type) return preview;
        return entry.type === 'code' ? source.code : source.raw;
    };
    const createEntry = (block, index) => {
        const entry = createBlockEntry(block, onCreateCodeCopyButton, codeExpanded, readSource);
        entry.blockIndex = index;
        return entry;
    };

    // Only check earlier frozen blocks if `text_replace` happened OR if a transient unconfirmed fence line shifted!
    // During normal streaming, `0 .. st.prevConfirmedCount - 1` are skipped in O(1)!
    let divergeIdx = -1;
    const checkStartIdx = parsed.replaced ? 0 : Math.min(st.frozenEntries.length, st.prevConfirmedCount || 0);
    const minCheck = Math.min(st.frozenEntries.length, completedCount);
    for (let i = checkStartIdx; i < minCheck; i++) {
        if (!matchesBlock(st.frozenEntries[i], blocks[i])) {
            divergeIdx = i;
            break;
        }
    }
    if (divergeIdx === -1 && st.frozenEntries.length > completedCount) {
        divergeIdx = completedCount;
    }

    if (divergeIdx !== -1) {
        while (st.frozenEntries.length > divergeIdx) {
            const removed = st.frozenEntries.pop();
            try { bodyBox.remove_child(removed.actor); removed.actor.destroy(); } catch (_) {}
        }
        if (st.tailEntry) {
            try { bodyBox.remove_child(st.tailEntry.actor); st.tailEntry.actor.destroy(); } catch (_) {}
            st.tailEntry = null;
        }
    }

    if (st.codeExpanded !== codeExpanded) {
        for (let i = 0; i < st.frozenEntries.length; i++) {
            const entry = st.frozenEntries[i];
            if (entry.type === 'code') updateBlockEntryInPlace(entry, blocks[i], codeExpanded);
        }
        st.codeExpanded = codeExpanded;
    }

    // Materialize newly completed blocks (`st.frozenEntries.length .. completedCount - 1`)
    while (st.frozenEntries.length < completedCount) {
        const idx = st.frozenEntries.length;
        const targetBlock = blocks[idx];

        if (st.tailEntry && st.tailEntry.type === targetBlock.type) {
            st.tailEntry.blockIndex = idx;
            updateBlockEntryInPlace(st.tailEntry, targetBlock, codeExpanded);
            st.frozenEntries.push(st.tailEntry);
            st.tailEntry = null;
        } else {
            const entry = createEntry(targetBlock, idx);
            if (st.tailEntry?.actor && st.tailEntry.actor.get_parent() === bodyBox) {
                bodyBox.insert_child_below(entry.actor, st.tailEntry.actor);
            } else {
                addEntryActor(entry.actor);
            }
            st.frozenEntries.push(entry);
        }
    }

    // Update or create the single active mutable tail block
    if (st.tailEntry && st.tailEntry.type === tailBlock.type) {
        st.tailEntry.blockIndex = completedCount;
        updateBlockEntryInPlace(st.tailEntry, tailBlock, codeExpanded);
    } else {
        if (st.tailEntry) {
            try { bodyBox.remove_child(st.tailEntry.actor); st.tailEntry.actor.destroy(); } catch (_) {}
        }
        st.tailEntry = createEntry(tailBlock, completedCount);
        addEntryActor(st.tailEntry.actor);
    }
    st.prevConfirmedCount = parsed.confirmedCount;

    updateNotice();
}
