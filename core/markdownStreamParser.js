/**
 * Pure-JS Incremental Streaming Markdown-to-Pango Parser (Stage D1, zero GJS dependencies).
 *
 * Key optimizations over full-string `parseMarkdownBlocks(rawText)`:
 * 1. Maintains a checkpoint at the start of the active trailing line (`_checkpointOffset`):
 *    - Completed blocks (`_confirmedBlocks`) are frozen and NEVER re-parsed on subsequent `append`/`update` calls.
 *    - Completed lines inside an open text block cache their `formatLineToPango(line)` output so appending tokens
 *      to line N never re-runs regexes on lines `0 .. N - 1`.
 * 2. Handles arbitrary chunk boundaries cleanly: `\r\n` split across chunks, multi-byte Chinese/emoji characters,
 *    split ```` ```lang ```` fences, unclosed inline formatting, and Pango/XML tag injection.
 * 3. Supports `text_replace` (non-prefix updates) via automatic reset + re-parse (`replaced: true`).
 * 4. Defers expensive inline regex formatting on huge streaming paragraphs (`> deferFormattingThresholdChars`)
 *    until stream completion (`finalize: true`), while ALWAYS preserving exact raw copyable text/code.
 */

export const DEFAULT_DEFER_MARKUP_CHARS = 12000;

export function escapePango(text) {
    if (typeof text !== 'string' || !text) return '';
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function inlineMarkdownToPango(text) {
    if (typeof text !== 'string' || !text) return '';
    const codeSpans = [];
    // Extract inline code spans into placeholders first so outer **bold** / *italic* can wrap them cleanly.
    let withPlaceholders = text;
    if (text.includes('`')) {
        const runs = backtickRuns(text);
        let start = 0;
        let parts = '';
        for (const [open, {length, close}] of runs) {
            if (open < start || close === undefined) continue;
            const idx = codeSpans.length;
            codeSpans.push(`<tt>${escapePango(text.slice(open + length, close))}</tt>`);
            parts += text.slice(start, open) + `\u0000CODE_${idx}\u0000`;
            start = close + length;
        }
        withPlaceholders = parts + text.slice(start);
    }

    let escaped = escapePango(withPlaceholders);
    // Markdown links [label](url) -> underlined label (url)
    escaped = escaped.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<u>$1</u> <small>($2)</small>');
    // Bold **text** or __text__
    escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    escaped = escaped.replace(/__([^_\n]+)__/g, '<b>$1</b>');
    // Italic *text*
    escaped = escaped.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s).,!?:;，。！？：；）])/g, '$1<i>$2</i>');
    // Strikethrough ~~text~~
    escaped = escaped.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');

    return escaped.replace(/\u0000CODE_(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] ?? '');
}

export function formatLineToPango(line) {
    const trimmed = line.trimStart();
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
        const content = inlineMarkdownToPango(headingMatch[2].trim());
        return `<b>${content}</b>`;
    }
    const bulletMatch = /^(\s*)([-*+])\s+(.+)$/.exec(line);
    if (bulletMatch) {
        const indent = '  '.repeat(Math.min(4, Math.floor(bulletMatch[1].length / 2)));
        return `${indent}• ${inlineMarkdownToPango(bulletMatch[3])}`;
    }
    const orderedMatch = /^(\s*)(\d+[.)])\s+(.+)$/.exec(line);
    if (orderedMatch) {
        const indent = '  '.repeat(Math.min(4, Math.floor(orderedMatch[1].length / 2)));
        return `${indent}<b>${escapePango(orderedMatch[2])}</b> ${inlineMarkdownToPango(orderedMatch[3])}`;
    }
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
        return `┃ <i>${inlineMarkdownToPango(quoteMatch[1])}</i>`;
    }
    if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
        return '────────────';
    }
    return inlineMarkdownToPango(line);
}

const OPEN_FENCE_RE = /^\s*```([\w.+-]*)\s*$/;
const CLOSE_FENCE_RE = /^\s*```\s*$/;

export const MAX_TABLE_COLUMNS = 12;
export const MAX_TABLE_ROWS = 120;

const TABLE_BLOCK_START = /^(?:#{1,6}(?:\s|$)|>|[-*+]\s|\d+[.)]\s|(?:[-*_]\s*){3,}$)/;

function backtickRuns(line) {
    const runs = new Map();
    const nextByLength = new Map();
    const matches = [...line.matchAll(/`+/g)];
    for (let i = matches.length - 1; i >= 0; i--) {
        const {0: run, index} = matches[i];
        const length = run.length;
        runs.set(index, {length, close: nextByLength.get(length)});
        nextByLength.set(length, index);
    }
    return new Map([...runs].reverse());
}

function scanTableCells(line) {
    // An unmatched run never hides pipes.
    const runs = line.includes('`') ? backtickRuns(line) : null;
    const cells = [];
    let start = 0;
    let lastPipe = -1;
    let firstPipe = -1;
    let codeEnd = -1;
    for (let i = 0; i < line.length; i++) {
        if (i === codeEnd) {
            while (line[i + 1] === '`') i++;
            codeEnd = -1;
        } else if (line[i] === '`' && codeEnd < 0) {
            codeEnd = runs.get(i)?.close ?? -1;
            while (line[i + 1] === '`') i++;
        } else if (line[i] === '\\' && codeEnd < 0 && /[\\|`]/.test(line[i + 1] ?? '')) {
            i++;
        } else if (line[i] === '|' && codeEnd < 0) {
            if (firstPipe < 0) firstPipe = i;
            lastPipe = i;
            cells.push(line.slice(start, i).trim());
            start = i + 1;
        }
    }
    if (firstPipe < 0) return {cells: [line.trim()], hasPipe: false};
    if (!line.slice(0, firstPipe).trim()) cells.shift();
    const rest = line.slice(lastPipe + 1).trim();
    if (rest) cells.push(rest);
    return {cells, hasPipe: true};
}

function tableRowCells(line) {
    const trimmed = line.trimStart();
    if (!trimmed.includes('|') || OPEN_FENCE_RE.test(line) || TABLE_BLOCK_START.test(trimmed)) return null;
    const {cells, hasPipe} = scanTableCells(line);
    return hasPipe && cells.length ? cells : null;
}

function tableAlignments(line, count) {
    if (!/^[\s|:\-]+$/.test(line)) return null;
    const {cells} = scanTableCells(line);
    if (cells.length !== count || !cells.every(cell => /^:?-+:?$/.test(cell))) return null;
    return cells.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left');
}

function formatTableCell(source) {
    const raw = source.replace(/(\\+)(\|)?/g, (_, escapes, pipe) =>
        pipe ? escapes.slice(0, escapes.length - (escapes.length % 2)) + pipe : escapes);
    return {raw, pango: inlineMarkdownToPango(raw)};
}

function formatTableRow(cells, count) {
    return Array.from({length: count}, (_, col) => formatTableCell(cells[col] ?? ''));
}

function openTable(header, delimiter, separator, alignments) {
    return {
        block: {
            type: 'table',
            headers: header.cells.map(formatTableCell),
            alignments,
            rows: [],
            truncatedRows: 0,
            raw: header.line + header.separator + delimiter,
            closed: false,
        },
        separator,
    };
}

export function parseMarkdownBlocks(markdown) {
    if (typeof markdown !== 'string' || !markdown) return [];
    const parser = new StreamingMarkdownParser({deferMarkupThresholdChars: Infinity});
    return parser.update(markdown, {finalize: true}).blocks;
}

export class StreamingMarkdownParser {
    constructor({
        deferMarkupThresholdChars = DEFAULT_DEFER_MARKUP_CHARS,
    } = {}) {
        this._deferThreshold = Math.max(1024, Number(deferMarkupThresholdChars) || DEFAULT_DEFER_MARKUP_CHARS);
        this.reset();
    }

    reset() {
        this._rawInput = '';
        this._checkpointOffset = 0;

        this._confirmedBlocks = [];
        this._pendingTableHeader = null;
        this._activeTable = null;
        this._finalized = false;
        this._inCode = false;
        this._codeLang = '';
        this._codeLines = [];
        this._codePrefix = '';
        this._codeCharCount = 0;

        this._resetOpenTextState();

        this.stats = {
            incrementalUpdates: 0,
            fullResets: 0,
            linesFormatted: 0,
        };
    }

    _resetOpenTextState() {
        this._textRawLines = [];
        this._textPangoLines = [];
        this._textCharCount = 0;
        this._firstNonEmptyIdx = -1;
        this._lastNonEmptyIdx = -1;
        this._pendingEmptyCount = 0;
        this._committedRawJoined = '';
        this._committedEscapedJoined = '';
        this._committedPangoJoined = '';
        this._hasLazyNullPango = false;
    }

    get confirmedBlockCount() {
        return this._confirmedBlocks.length;
    }

    _materializeOpenTextBlock(deferFormatting = false) {
        if (this._firstNonEmptyIdx === -1 || this._lastNonEmptyIdx < this._firstNonEmptyIdx) {
            return null;
        }
        const raw = this._committedRawJoined;
        if (!raw) return null;

        if (deferFormatting) {
            return {
                type: 'text',
                raw,
                pango: this._committedEscapedJoined,
                deferredFormatting: true,
            };
        }

        this._ensureCommittedPangoJoined();
        return {
            type: 'text',
            raw,
            pango: this._committedPangoJoined,
        };
    }

    _ensureCommittedPangoJoined() {
        if (!this._hasLazyNullPango || this._firstNonEmptyIdx === -1) {
            return;
        }
        const pangoParts = [];
        for (let i = this._firstNonEmptyIdx; i <= this._lastNonEmptyIdx; i++) {
            let formatted = this._textPangoLines[i];
            if (formatted === null || formatted === undefined) {
                formatted = formatLineToPango(this._textRawLines[i]);
                this._textPangoLines[i] = formatted;
                this.stats.linesFormatted++;
            }
            pangoParts.push(formatted);
        }
        this._committedPangoJoined = pangoParts.join('\n');
        this._hasLazyNullPango = false;
    }

    _closeTable() {
        this._confirmedBlocks.push({...this._activeTable.block, closed: true});
        this._activeTable = null;
    }

    _consumeTableLine(line, separator, allowLazyTextPango) {
        if (this._activeTable) {
            const cells = tableRowCells(line);
            if (cells) {
                const table = this._activeTable;
                if (table.block.rows.length < MAX_TABLE_ROWS) {
                    table.block.rows.push(formatTableRow(cells, table.block.headers.length));
                } else {
                    table.block.truncatedRows = (table.block.truncatedRows || 0) + 1;
                }
                table.block.raw += table.separator + line;
                table.separator = separator;
                return;
            }
            this._closeTable();
        }
        if (!this._inCode) {
            const header = this._pendingTableHeader;
            if (header) {
                this._pendingTableHeader = null;
                const alignments = tableAlignments(line, header.cells.length);
                if (alignments) {
                    const text = this._materializeOpenTextBlock();
                    if (text) this._confirmedBlocks.push(text);
                    this._resetOpenTextState();
                    this._activeTable = openTable(header, line, separator, alignments);
                    return;
                }
                this._consumeCompletedLine(header.line, allowLazyTextPango);
            }
            const cells = tableRowCells(line);
            if (cells && cells.length <= MAX_TABLE_COLUMNS) {
                this._pendingTableHeader = {line, cells, separator};
                return;
            }
        }
        this._consumeCompletedLine(line, allowLazyTextPango);
    }

    _consumeCompletedLine(line, allowLazyTextPango) {
        if (!this._inCode) {
            const fenceMatch = OPEN_FENCE_RE.exec(line);
            if (fenceMatch) {
                const flushed = this._materializeOpenTextBlock();
                if (flushed) {
                    this._confirmedBlocks.push(flushed);
                }
                this._resetOpenTextState();

                this._inCode = true;
                this._codeLang = (fenceMatch[1] || '').trim().toLowerCase();
                this._codeLines = [];
                this._codePrefix = '';
                this._codeCharCount = 0;
                return;
            }

            const lineIdx = this._textRawLines.length;
            this._textRawLines.push(line);
            this._textCharCount += line.length + 1;

            let formattedLine = null;
            if (allowLazyTextPango && this._textCharCount > this._deferThreshold) {
                this._textPangoLines.push(null);
            } else {
                formattedLine = formatLineToPango(line);
                this._textPangoLines.push(formattedLine);
                this.stats.linesFormatted++;
            }

            if (line === '') {
                if (this._firstNonEmptyIdx !== -1) {
                    this._pendingEmptyCount++;
                }
            } else {
                const escapedLine = escapePango(line);
                if (this._firstNonEmptyIdx === -1) {
                    this._firstNonEmptyIdx = lineIdx;
                    this._committedRawJoined = line;
                    this._committedEscapedJoined = escapedLine;
                    if (formattedLine !== null) {
                        this._committedPangoJoined = formattedLine;
                    } else {
                        this._hasLazyNullPango = true;
                    }
                } else {
                    const sep = '\n'.repeat(this._pendingEmptyCount + 1);
                    this._committedRawJoined += sep + line;
                    this._committedEscapedJoined += sep + escapedLine;
                    if (!this._hasLazyNullPango && formattedLine !== null) {
                        this._committedPangoJoined += sep + formattedLine;
                    } else {
                        this._hasLazyNullPango = true;
                    }
                }
                this._lastNonEmptyIdx = lineIdx;
                this._pendingEmptyCount = 0;
            }
            return;
        }

        if (CLOSE_FENCE_RE.test(line)) {
            this._confirmedBlocks.push({
                type: 'code',
                lang: this._codeLang || 'code',
                code: this._codePrefix,
                closed: true,
            });
            this._inCode = false;
            this._codeLang = '';
            this._codeLines = [];
            this._codePrefix = '';
            this._codeCharCount = 0;
            return;
        }

        this._codePrefix = this._codeLines.length === 0 ? line : `${this._codePrefix}\n${line}`;
        this._codeLines.push(line);
        this._codeCharCount += line.length + 1;
    }

    /**
     * Updates the parser state for `nextRawMarkdown` (either a prefix extension or a full replacement)
     * and returns `{blocks, confirmedCount, tailBlocks, replaced}`.
     */
    update(nextRawMarkdown, {finalize = false} = {}) {
        const raw = typeof nextRawMarkdown === 'string' ? nextRawMarkdown : '';
        if (!raw) {
            const hadPrior = this._rawInput.length > 0;
            this.reset();
            return {
                blocks: [],
                confirmedCount: 0,
                tailBlocks: [],
                replaced: hadPrior,
            };
        }

        let replaced = false;
        // Detect non-prefix replacement (`text_replace`) OR `\r` at boundary where `\n` arrived next
        if (this._rawInput && (!raw.startsWith(this._rawInput) || (this._finalized && raw !== this._rawInput))) {
            this.reset();
            this.stats.fullResets++;
            replaced = true;
        } else if (this._rawInput && raw.length > this._rawInput.length) {
            this.stats.incrementalUpdates++;
        }

        this._rawInput = raw;

        // Keep original separators for table copy, including split CRLF.
        const newline = /\r\n?|\n/g;
        newline.lastIndex = this._checkpointOffset;
        for (let match; (match = newline.exec(raw)); ) {
            if (!finalize && match[0] === '\r' && newline.lastIndex === raw.length) break;
            const line = raw.slice(this._checkpointOffset, match.index);
            this._checkpointOffset = newline.lastIndex;
            this._consumeTableLine(line, match[0], !finalize);
        }

        let tailLine = raw.slice(this._checkpointOffset);
        if (!finalize && tailLine.endsWith('\r')) tailLine = tailLine.slice(0, -1);
        if (finalize && !this._finalized) {
            // Keep the existing fenced-code EOF semantics.
            if (tailLine && !this._inCode && !OPEN_FENCE_RE.test(tailLine)) {
                this._consumeTableLine(tailLine, '', false);
                this._checkpointOffset = raw.length;
                tailLine = '';
            }
            if (this._pendingTableHeader) {
                this._consumeCompletedLine(this._pendingTableHeader.line, false);
                this._pendingTableHeader = null;
            }
            if (this._activeTable) this._closeTable();
            this._finalized = true;
        }
        const tailBlocks = this._computeTailBlocks(tailLine, finalize);

        const blocks = this._confirmedBlocks.concat(tailBlocks);

        return {
            blocks,
            confirmedCount: this._confirmedBlocks.length,
            tailBlocks,
            replaced,
        };
    }

    _computeTailBlocks(tailLine, finalize) {
        const projected = [];
        if (this._activeTable) {
            const {block, separator} = this._activeTable;
            const cells = tableRowCells(tailLine);
            const rows = block.rows.slice();
            if (cells && rows.length < MAX_TABLE_ROWS) {
                rows.push(formatTableRow(cells, block.headers.length));
            }
            projected.push({
                ...block,
                rows,
                raw: cells ? block.raw + separator + tailLine : block.raw,
                closed: Boolean(tailLine && !cells),
            });
            if (!tailLine || cells) return projected;
        }
        const header = this._pendingTableHeader;
        if (header) {
            const alignments = tableAlignments(tailLine, header.cells.length);
            if (alignments) {
                const text = this._materializeOpenTextBlock();
                if (text) projected.push(text);
                projected.push(openTable(header, tailLine, '', alignments).block);
                return projected;
            }
        }
        // A partial delimiter can become valid on the next append. Commit the
        // header as text only when this candidate line reaches a boundary.
        return projected.concat(this._computeOrdinaryTail(tailLine, finalize, header?.line));
    }

    _computeOrdinaryTail(tailLine, finalize, pendingLine) {
        const deferFormatting = !finalize && (this._textCharCount + tailLine.length + (pendingLine?.length ?? 0) > this._deferThreshold);

        if (!this._inCode) {
            const fenceMatch = OPEN_FENCE_RE.exec(tailLine);
            if (fenceMatch) {
                const out = [];
                const flushed = this._materializeOpenTextBlock();
                if (pendingLine) out.push(...this._computeOrdinaryTail(pendingLine, finalize));
                else if (flushed) out.push(flushed);
                out.push({
                    type: 'code',
                    lang: (fenceMatch[1] || '').trim().toLowerCase() || 'code',
                    code: '',
                    closed: false,
                });
                return out;
            }

            const extraLines = [pendingLine, tailLine].filter(Boolean);
            if (!extraLines.length) {
                const textBlock = this._materializeOpenTextBlock(deferFormatting);
                return textBlock ? [textBlock] : [];
            }

            const sep = this._firstNonEmptyIdx === -1 ? '' : '\n'.repeat(this._pendingEmptyCount + 1);
            const extraRaw = extraLines.join('\n');
            const raw = this._firstNonEmptyIdx === -1
                ? extraRaw
                : `${this._committedRawJoined}${sep}${extraRaw}`;

            if (deferFormatting) {
                const tailEscaped = escapePango(extraRaw);
                const pango = this._firstNonEmptyIdx === -1
                    ? tailEscaped
                    : `${this._committedEscapedJoined}${sep}${tailEscaped}`;
                return [{
                    type: 'text',
                    raw,
                    pango,
                    deferredFormatting: true,
                }];
            }

            this._ensureCommittedPangoJoined();
            const tailPango = extraLines.map(formatLineToPango).join('\n');
            this.stats.linesFormatted += extraLines.length;
            const pango = this._firstNonEmptyIdx === -1
                ? tailPango
                : `${this._committedPangoJoined}${sep}${tailPango}`;
            return [{
                type: 'text',
                raw,
                pango,
            }];
        }

        // Currently inside a fenced code block (`this._inCode === true`)
        if (CLOSE_FENCE_RE.test(tailLine)) {
            return [{
                type: 'code',
                lang: this._codeLang || 'code',
                code: this._codePrefix,
                closed: true,
            }];
        }

        const combinedCode = this._codeLines.length === 0
            ? tailLine
            : `${this._codePrefix}\n${tailLine}`;
        return [{
            type: 'code',
            lang: this._codeLang || 'code',
            code: combinedCode,
            closed: false,
        }];
    }
}
