import { foldedRanges, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import {
    countColumn,
    MapMode,
    Prec,
    RangeSetBuilder,
    StateEffect,
    type ChangeDesc,
    type EditorState,
    type Line,
    type Transaction,
} from '@codemirror/state';
import {
    Decoration,
    EditorView,
    ViewPlugin,
    WidgetType,
    type DecorationSet,
    type PluginValue,
    type ViewUpdate,
} from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

import type { CodeMirrorControl, MarkdownEditorContentScriptModule } from 'api/types';

const WRAPPED_LINE_CLASS = 'cm-wrapped-line-indent';
// Distinguishes prefix tab widgets from native tabs, which CodeMirror also renders as `.cm-tab`.
const TAB_WIDGET_CLASS = 'cm-wrapped-line-indent-tab';
const FIRST_WORD_CLASS = 'cm-wrapped-line-indent-first-word';
/**
 * Matches the text after a prefix up to its first natural break opportunity: whitespace, a
 * hyphen, or a CJK character. Leading hyphens are included.
 *
 * Examples:
 * - `https://example.com/a-b text` → `https://example.com/a`
 * - `--option value` → `--option`
 * - `Joplin笔记` → `Joplin`; `笔记` → no match
 */
const FIRST_WORD_PATTERN = /^-*[^\s\-\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
const TASK_LIST_CHECKBOX_PATTERN = /\[[ xX]\]/;
const INDENT_PREFIX_MARK_NODES = new Set(['QuoteMark', 'ListMark', 'TaskMarker']);
const INDENT_EXCLUDED_NODES = new Set(['CodeBlock', 'FencedCode', 'CodeInfo', 'HorizontalRule']);
const MEASUREMENT_EPSILON = 0.25;

const firstWordDecoration = Decoration.mark({ class: FIRST_WORD_CLASS });

const measurementsChanged = StateEffect.define<void>();

interface MeasurementTarget {
    fallbackKey: string;
    // Tab stops the prefix's tab widgets span, and the space width they were sized with.
    tabColumns: number;
    tabSpaceWidth: number;
    to: number;
}

interface PrefixMeasurement {
    basePadding: number;
    // Space width that sizes tab widgets; only set for prefixes with tabs.
    tabSpaceWidth?: number;
    width: number;
}

interface LineMeasurement extends PrefixMeasurement {
    fallbackKey: string;
}

interface MeasuredLine extends LineMeasurement {
    from: number;
}

interface MeasureReadResult {
    lines: MeasuredLine[];
    needsRetry: boolean;
}

class TabWidget extends WidgetType {
    public constructor(private readonly width: number) {
        super();
    }

    public override eq(other: WidgetType): boolean {
        return other instanceof TabWidget && other.width === this.width;
    }

    public toDOM(): HTMLElement {
        const element = document.createElement('span');
        element.textContent = '\t';
        // `cm-tab` keeps CodeMirror's inline-block tab styling, which the fixed width needs.
        element.className = `cm-tab ${TAB_WIDGET_CLASS}`;
        element.style.width = `${this.width}px`;
        return element;
    }

    public override ignoreEvent(): boolean {
        return false;
    }
}

export function getTabReplacementWidth(textBeforeTab: string, tabSize: number, characterWidth: number): number {
    const column = countColumn(textBeforeTab, tabSize);
    return (tabSize - (column % tabSize)) * characterWidth;
}

/**
 * Finds the leading run of whitespace and Markdown marker nodes on a line.
 * Lines the parser has not reached yet have no prefix until the syntax tree catches up.
 *
 * Examples:
 * - `   text` → `   `
 * - `  - item`, `  * [x] task`, `  12. item` → `  - `, `  * [x] `, `  12. `
 * - `> > nested quote`, `> - item` → `> > `, `> - `
 */
export function findIndentPrefix(state: EditorState, line: Line): string | null {
    if (!syntaxTreeAvailable(state, line.to)) {
        return null;
    }

    const tree = syntaxTree(state);
    let offset = 0;
    while (offset < line.length) {
        const character = line.text[offset];
        if (character === ' ' || character === '\t') {
            offset++;
            continue;
        }

        const position = line.from + offset;
        const node = tree.resolveInner(position, 1);
        if (!INDENT_PREFIX_MARK_NODES.has(node.name) || node.from !== position) {
            break;
        }

        offset = node.to - line.from;
    }

    return offset > 0 ? line.text.slice(0, offset) : null;
}

function intersectsFoldedRange(state: EditorState, from: number, to: number): boolean {
    let intersects = false;
    foldedRanges(state).between(from, to, (foldFrom, foldTo) => {
        if (foldFrom < to && foldTo > from) {
            intersects = true;
            return false;
        }

        return undefined;
    });

    return intersects;
}

// Callers must check that the tree covers `to`; findIndentPrefix does this for its line.
function isInIndentExcludedSyntax(state: EditorState, from: number, to: number): boolean {
    const tree = syntaxTree(state);

    for (const position of from === to ? [from] : [from, to]) {
        let node: SyntaxNode | null = tree.resolveInner(position, 1);
        while (node) {
            if (INDENT_EXCLUDED_NODES.has(node.name)) {
                return true;
            }

            node = node.parent;
        }
    }

    return false;
}

/** Replaces the prefix's tabs with fixed-width widgets and returns the tab columns they span. */
function addTabReplacementDecorations(
    builder: RangeSetBuilder<Decoration>,
    line: Line,
    prefix: string,
    tabSize: number,
    spaceWidth: number
): number {
    let tabColumns = 0;

    for (let index = 0; index < prefix.length; index++) {
        if (prefix[index] === '\t') {
            const columns = getTabReplacementWidth(prefix.slice(0, index), tabSize, 1);
            tabColumns += columns;
            builder.add(
                line.from + index,
                line.from + index + 1,
                Decoration.replace({ widget: new TabWidget(columns * spaceWidth) })
            );
        }
    }

    return tabColumns;
}

/**
 * Measures the width of a space in an element's font, which browsers multiply by `tab-size` to
 * place native tab stops. Includes letter and word spacing, which browsers add to that width.
 * Returns null when the font can't be measured.
 */
function measureSpaceWidth(element: HTMLElement, context: CanvasRenderingContext2D | null): number | null {
    if (!context) {
        return null;
    }

    const style = getComputedStyle(element);
    if (!style.font) {
        return null;
    }

    context.font = style.font;
    const spacing = (Number.parseFloat(style.letterSpacing) || 0) + (Number.parseFloat(style.wordSpacing) || 0);
    const width = context.measureText(' ').width + spacing;
    return width > 0 ? width : null;
}

export function getLineDecorationStyle(width: number, linePaddingLeft: number): string {
    const paddingLeft = width + linePaddingLeft;

    return `padding-left: ${paddingLeft}px; text-indent: -${width}px;`;
}

function getLineElementAt(view: EditorView, position: number): HTMLElement | null {
    const { node } = view.domAtPos(position);
    const element = node instanceof HTMLElement ? node : node.parentElement;
    return element?.closest<HTMLElement>('.cm-line') ?? null;
}

function getLineClassKey(lineElement: HTMLElement): string {
    const classes: string[] = [];
    for (const className of lineElement.classList) {
        if (className !== WRAPPED_LINE_CLASS) {
            classes.push(className);
        }
    }

    classes.sort();
    return classes.join(' ');
}

function readBasePaddingLeft(lineElement: HTMLElement): number {
    const inlinePaddingLeft = lineElement.classList.contains(WRAPPED_LINE_CLASS) ? lineElement.style.paddingLeft : '';
    if (inlinePaddingLeft) {
        lineElement.style.paddingLeft = '';
    }

    const paddingLeft = Number.parseFloat(getComputedStyle(lineElement).paddingLeft);

    if (inlinePaddingLeft) {
        lineElement.style.paddingLeft = inlinePaddingLeft;
    }

    return Number.isFinite(paddingLeft) ? paddingLeft : 0;
}

/**
 * Returns the base padding for a line's class list, reading the DOM only on a cache miss.
 * A decorated line's inline padding is cleared briefly for the read. That is cheap: an
 * attribute-only mutation makes CodeMirror schedule one extra measure frame and rewrite the
 * line's attributes, but it doesn't run a plugin update or remeasure prefixes.
 */
function getCachedBasePaddingLeft(lineElement: HTMLElement, classPaddings: Map<string, number>): number {
    const classKey = getLineClassKey(lineElement);
    const cached = classPaddings.get(classKey);
    if (cached !== undefined) {
        return cached;
    }

    const paddingLeft = readBasePaddingLeft(lineElement);
    classPaddings.set(classKey, paddingLeft);
    return paddingLeft;
}

function resolveLineBasePadding(view: EditorView, position: number, classPaddings: Map<string, number>): number | null {
    const lineElement = getLineElementAt(view, position);
    return lineElement ? getCachedBasePaddingLeft(lineElement, classPaddings) : null;
}

function createLineDecoration(width: number, linePaddingLeft: number): Decoration {
    return Decoration.line({
        attributes: {
            class: WRAPPED_LINE_CLASS,
            style: getLineDecorationStyle(width, linePaddingLeft),
        },
    });
}

/**
 * Treats task checkbox states as one prefix, so toggling a checkbox keeps a line's measurement.
 *
 * Examples:
 * - `- [x] `, `- [X] ` → `- [ ] `
 * - `> - ` → `> - `
 */
function getFallbackPrefixKey(prefixText: string): string {
    return prefixText.replace(TASK_LIST_CHECKBOX_PATTERN, '[ ]');
}

/**
 * Moves line measurements keyed by line start through a document change.
 *
 * A line start follows the text after it: Enter at a line start moves its measurement to the
 * new position of its content. Starts whose first character is deleted are dropped, so a
 * deleted line's measurement can't land on the line that takes its place.
 */
function mapLineMeasurements(
    measurements: Map<number, LineMeasurement>,
    changes: ChangeDesc
): Map<number, LineMeasurement> {
    const mapped = new Map<number, LineMeasurement>();
    for (const [from, measurement] of measurements) {
        const mappedFrom = changes.mapPos(from, 1, MapMode.TrackAfter);
        if (mappedFrom !== null) {
            mapped.set(mappedFrom, measurement);
        }
    }

    return mapped;
}

function getMeasurementSignature(view: EditorView): string {
    return [view.defaultCharacterWidth, view.defaultLineHeight, view.scaleX, view.scaleY, view.state.tabSize].join(':');
}

function hasSignificantChange(previous: number | undefined, next: number): boolean {
    return previous === undefined || Math.abs(previous - next) > MEASUREMENT_EPSILON;
}

function resolveMeasuredValue(previous: number | undefined, next: number): number {
    return hasSignificantChange(previous, next) ? next : (previous ?? next);
}

/**
 * Detects updates that may change the CSS padding of a line class list.
 *
 * `geometryChanged` is also true for every document change, which cannot restyle a class list,
 * so only reconfigurations (themes, gutters) and geometry changes without edits count.
 */
function mayChangeLineStyles(update: ViewUpdate): boolean {
    return (
        update.transactions.some((transaction) => transaction.reconfigured) ||
        (update.geometryChanged && !update.docChanged)
    );
}

/**
 * Detects a transaction that replaces the whole document in one change.
 *
 * Examples:
 * - Note switches or sync refreshes: replace `[0, previousDoc.length]`
 * - Ordinary edits: insert/delete only part of the previous document
 */
export function isFullDocumentReplace(transaction: Transaction): boolean {
    if (!transaction.docChanged) {
        return false;
    }

    const docLength = transaction.startState.doc.length;
    let changeCount = 0;
    // Counter (not boolean) because TS doesn't track assignments inside the callback
    let fullDocumentChangeCount = 0;

    transaction.changes.iterChanges((fromA, toA) => {
        changeCount++;
        if (fromA === 0 && toA === docLength) {
            fullDocumentChangeCount++;
        }
    });

    return fullDocumentChangeCount === 1 && changeCount === 1;
}

/**
 * Measures a prefix's rendered width, as it will render once its tab widgets are sized to the
 * space width of their font. The widgets currently in place were sized with
 * `target.tabSpaceWidth`, so the width is corrected for the difference in this same pass
 * instead of waiting for another measurement after the widgets are resized.
 */
function measurePrefix(
    view: EditorView,
    from: number,
    target: MeasurementTarget,
    getSpaceMeasureContext: () => CanvasRenderingContext2D | null
): Pick<PrefixMeasurement, 'tabSpaceWidth' | 'width'> | null {
    if (!(view.scaleX > 0)) {
        return null;
    }

    const startCoords = view.coordsAtPos(from, 1);
    const endCoords = view.coordsAtPos(target.to, -1);
    if (!startCoords || !endCoords) {
        return null;
    }

    const renderedWidth = (endCoords.left - startCoords.left) / view.scaleX;
    if (!Number.isFinite(renderedWidth) || renderedWidth <= 0) {
        return null;
    }

    if (target.tabColumns === 0) {
        return { width: renderedWidth };
    }

    // The widget inherits the font a native tab at the same position would use.
    const tabElement = getLineElementAt(view, from)?.querySelector<HTMLElement>(`.${TAB_WIDGET_CLASS}`);
    const tabSpaceWidth =
        (tabElement && measureSpaceWidth(tabElement, getSpaceMeasureContext())) ?? target.tabSpaceWidth;
    const width = renderedWidth + target.tabColumns * (tabSpaceWidth - target.tabSpaceWidth);
    if (!Number.isFinite(width) || width <= 0) {
        return null;
    }

    return { tabSpaceWidth, width };
}

class WrappedLineIndentPlugin implements PluginValue {
    public decorations: DecorationSet = Decoration.none;

    private destroyed = false;

    private spaceMeasureContext: CanvasRenderingContext2D | null = null;

    // Exact measurements by line start, moved through document changes so edits keep them.
    private measuredLines = new Map<number, LineMeasurement>();

    // Latest measurement by normalized prefix, shown until a line has its own measurement.
    private readonly fallbackMeasurements = new Map<string, PrefixMeasurement>();

    // Base padding by line class list. Kept across document edits; cleared when styles may change.
    private readonly basePaddingsByClass = new Map<string, number>();

    private readonly visibleTargets = new Map<number, MeasurementTarget>();

    // One request object, so CodeMirror runs at most one measurement per measure cycle.
    private readonly measureRequest = {
        read: (view: EditorView): MeasureReadResult | null => (this.destroyed ? null : this.measurePrefixes(view)),
        write: (result: MeasureReadResult | null): void => {
            if (result && !this.destroyed) {
                this.applyMeasurements(result);
            }
        },
    };

    // Set by updates that may have changed how prefixes render, until a measurement has run.
    // It outlives the plugin's own refresh, which must not drop a remeasurement still queued.
    private remeasureVisibleLines = true;

    private measurementSignature: string;

    // Allows one extra refresh when coordinates are temporarily unavailable, without looping forever.
    private incompleteMeasurementRefreshSpent = false;

    private refreshScheduled = false;

    public constructor(private readonly view: EditorView) {
        this.measurementSignature = getMeasurementSignature(view);
        this.decorations = this.buildDecorations();
        this.requestMeasure();
    }

    public update(update: ViewUpdate): void {
        const nextMeasurementSignature = getMeasurementSignature(this.view);
        const metricsChanged = nextMeasurementSignature !== this.measurementSignature;
        if (metricsChanged) {
            this.measurementSignature = nextMeasurementSignature;
            this.fallbackMeasurements.clear();
        }

        if (update.transactions.some(isFullDocumentReplace)) {
            this.clearMeasurementCaches();
        } else if (update.docChanged) {
            this.measuredLines = mapLineMeasurements(this.measuredLines, update.changes);
        }

        // Any other update can change how prefixes render without touching the document:
        // Joplin reveals markup at the cursor, and since 3.7 toggles it on mouseup through a
        // transaction that carries only a private state effect. The plugin's own refresh only
        // applies widths it has just measured, so remeasuring after it could loop.
        const isRefreshTransaction = (transaction: Transaction): boolean =>
            transaction.effects.some((effect) => effect.is(measurementsChanged));
        const hasOwnRefresh = update.transactions.some(isRefreshTransaction);
        const isOwnRefreshOnly = hasOwnRefresh && update.transactions.every(isRefreshTransaction);
        if (!isOwnRefreshOnly) {
            this.incompleteMeasurementRefreshSpent = false;
        }

        if (!isOwnRefreshOnly || metricsChanged) {
            this.remeasureVisibleLines = true;
        }

        if (metricsChanged || mayChangeLineStyles(update)) {
            this.basePaddingsByClass.clear();
        }

        const shouldRebuildDecorations =
            update.docChanged ||
            update.viewportChanged ||
            metricsChanged ||
            hasOwnRefresh ||
            syntaxTree(update.startState) !== syntaxTree(update.state) ||
            foldedRanges(update.startState) !== foldedRanges(update.state);

        if (shouldRebuildDecorations) {
            this.decorations = this.buildDecorations();
        }

        this.requestMeasure();
    }

    public destroy(): void {
        this.destroyed = true;
        this.spaceMeasureContext = null;
        this.clearMeasurementCaches();
    }

    private getSpaceMeasureContext(): CanvasRenderingContext2D | null {
        this.spaceMeasureContext ??= document.createElement('canvas').getContext('2d');
        return this.spaceMeasureContext;
    }

    private clearMeasurementCaches(): void {
        this.visibleTargets.clear();
        this.measuredLines.clear();
        this.fallbackMeasurements.clear();
        this.basePaddingsByClass.clear();
    }

    /**
     * Decorates the visible lines with their last known measurements and records them as
     * measurement targets for the next measure cycle.
     */
    private buildDecorations(): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const state = this.view.state;
        const visibleLineStarts = new Set<number>();

        this.visibleTargets.clear();

        // CodeMirror splits very long lines across several visible ranges; decorate each line once.
        let lastLineTo = -1;

        for (const range of this.view.visibleRanges) {
            let position = Math.max(range.from, lastLineTo + 1);

            while (position <= range.to) {
                const line = state.doc.lineAt(position);
                if (this.addDecorationsForLine(builder, line)) {
                    visibleLineStarts.add(line.from);
                }

                lastLineTo = line.to;
                if (line.to >= range.to) {
                    break;
                }

                position = line.to + 1;
            }
        }

        this.pruneMeasurementCaches(visibleLineStarts);
        return builder.finish();
    }

    /** Returns whether the line has a prefix to measure. */
    private addDecorationsForLine(builder: RangeSetBuilder<Decoration>, line: Line): boolean {
        const prefix = findIndentPrefix(this.view.state, line);
        if (!prefix) {
            return false;
        }

        const prefixTo = line.from + prefix.length;
        if (
            intersectsFoldedRange(this.view.state, line.from, prefixTo) ||
            isInIndentExcludedSyntax(this.view.state, line.from, prefixTo)
        ) {
            return false;
        }

        const fallbackKey = getFallbackPrefixKey(prefix);

        // Prefer the line's own measurement, then the latest one for an equivalent prefix. A prefix
        // never measured before stays undecorated until the refresh that follows its measurement,
        // which lands before paint.
        const display = this.getMeasuredLine(line.from, fallbackKey) ?? this.fallbackMeasurements.get(fallbackKey);
        if (display && display.width > 0) {
            builder.add(line.from, line.from, createLineDecoration(display.width, display.basePadding));
        }

        const scaleX = this.view.scaleX > 0 ? this.view.scaleX : 1;
        const tabSpaceWidth = display?.tabSpaceWidth ?? this.view.defaultCharacterWidth / scaleX;
        const tabColumns = addTabReplacementDecorations(builder, line, prefix, this.view.state.tabSize, tabSpaceWidth);
        const firstWord = FIRST_WORD_PATTERN.exec(line.text.slice(prefix.length));
        if (firstWord) {
            builder.add(prefixTo, prefixTo + firstWord[0].length, firstWordDecoration);
        }

        this.visibleTargets.set(line.from, { fallbackKey, tabColumns, tabSpaceWidth, to: prefixTo });
        return true;
    }

    /**
     * Matches on the normalized prefix: a toggled checkbox would otherwise miss the line's own
     * measurement and show another line's fallback width, which differs while Joplin reveals
     * this line's markup. Any other prefix change misses, so the line is measured again.
     */
    private getMeasuredLine(from: number, fallbackKey: string): LineMeasurement | undefined {
        const measured = this.measuredLines.get(from);
        return measured?.fallbackKey === fallbackKey ? measured : undefined;
    }

    private pruneMeasurementCaches(visibleLineStarts: Set<number>): void {
        for (const from of this.measuredLines.keys()) {
            if (!visibleLineStarts.has(from)) {
                this.measuredLines.delete(from);
            }
        }
    }

    private hasUnmeasuredVisibleTarget(): boolean {
        for (const [from, target] of this.visibleTargets) {
            if (!this.getMeasuredLine(from, target.fallbackKey)) {
                return true;
            }
        }

        return false;
    }

    private requestMeasure(): void {
        const hasTargetsToMeasure = this.remeasureVisibleLines
            ? this.visibleTargets.size > 0
            : this.hasUnmeasuredVisibleTarget();
        if (hasTargetsToMeasure) {
            this.view.requestMeasure(this.measureRequest);
        }
    }

    private applyMeasurements(result: MeasureReadResult): void {
        let changed = false;

        for (const { basePadding, fallbackKey, from, tabSpaceWidth, width } of result.lines) {
            const previous = this.getMeasuredLine(from, fallbackKey);
            const next: LineMeasurement = {
                basePadding: resolveMeasuredValue(previous?.basePadding, basePadding),
                fallbackKey,
                tabSpaceWidth,
                width: resolveMeasuredValue(previous?.width, width),
            };
            if (
                !previous ||
                next.width !== previous.width ||
                next.basePadding !== previous.basePadding ||
                next.tabSpaceWidth !== previous.tabSpaceWidth
            ) {
                this.measuredLines.set(from, next);
                changed = true;
            }

            // Store the resolved values, so the fallback matches the line it was measured on.
            // Base padding depends on the line's class list, not its prefix, so a line with the same
            // prefix but different classes (such as an active or themed line) can show another
            // class list's padding from the fallback. Its own measurement replaces it before paint.
            this.fallbackMeasurements.set(fallbackKey, {
                basePadding: next.basePadding,
                tabSpaceWidth,
                width: next.width,
            });
        }

        const shouldRefreshForIncompleteMeasurement = result.needsRetry && !this.incompleteMeasurementRefreshSpent;
        if (shouldRefreshForIncompleteMeasurement) {
            this.incompleteMeasurementRefreshSpent = true;
        }

        if (changed || shouldRefreshForIncompleteMeasurement) {
            this.scheduleDecorationsRefresh();
        }
    }

    private scheduleDecorationsRefresh(): void {
        if (this.destroyed) {
            return;
        }

        if (this.refreshScheduled) {
            return;
        }

        this.refreshScheduled = true;
        // Leave CodeMirror's write phase before dispatching, but apply widths before paint.
        queueMicrotask(() => {
            this.refreshScheduled = false;
            if (this.destroyed) {
                return;
            }

            this.view.dispatch({ effects: measurementsChanged.of() });
        });
    }

    /**
     * Measures the visible lines recorded by the latest `buildDecorations` call. CodeMirror runs
     * this in its read phase, after every plugin update, so the targets always match the current state.
     */
    private measurePrefixes(view: EditorView): MeasureReadResult {
        const remeasureAll = this.remeasureVisibleLines;
        this.remeasureVisibleLines = false;
        const measuredPrefixes: Omit<MeasuredLine, 'basePadding'>[] = [];
        let needsRetry = false;

        // Read all prefix coordinates and fonts before resolving base paddings, so cache-miss style
        // toggles in `readBasePaddingLeft` never invalidate layout before later reads.
        for (const [from, target] of this.visibleTargets) {
            if (!remeasureAll && this.getMeasuredLine(from, target.fallbackKey)) {
                continue;
            }

            const prefix = measurePrefix(view, from, target, () => this.getSpaceMeasureContext());
            if (prefix) {
                measuredPrefixes.push({ fallbackKey: target.fallbackKey, from, ...prefix });
            } else {
                needsRetry = true;
            }
        }

        const lines: MeasuredLine[] = [];
        for (const prefix of measuredPrefixes) {
            const basePadding = resolveLineBasePadding(view, prefix.from, this.basePaddingsByClass);
            if (basePadding === null) {
                needsRetry = true;
                continue;
            }

            lines.push({ basePadding, ...prefix });
        }

        return { lines, needsRetry };
    }
}

export const wrappedLineIndentExtension = ViewPlugin.fromClass(WrappedLineIndentPlugin, {
    provide: (plugin) => [
        // Higher-precedence marks render innermost. This keeps the first-word mark inside Joplin's
        // inline code span; outside, it would split the span and its border in two.
        Prec.high(EditorView.decorations.of((view) => view.plugin(plugin)?.decorations ?? Decoration.none)),
        EditorView.theme({
            // Inline blocks, such as Joplin's hidden markup, inherit the line's negative
            // text-indent, which shifts their glyphs and distorts coordsAtPos.
            // :where() keeps specificity low so widgets can still set their own indent.
            [`& :where(.${WRAPPED_LINE_CLASS} *)`]: { textIndent: '0' },
            // The prefix's trailing space is a break opportunity, so a word too long for the row
            // would otherwise drop below its marker instead of breaking beside it.
            [`& .${FIRST_WORD_CLASS}`]: { wordBreak: 'break-all' },
        }),
    ],
});

export default (): MarkdownEditorContentScriptModule => {
    return {
        plugin: (codeMirrorWrapper: CodeMirrorControl) => {
            if (!codeMirrorWrapper.cm6) {
                return;
            }

            codeMirrorWrapper.addExtension(wrappedLineIndentExtension);
        },
    };
};
