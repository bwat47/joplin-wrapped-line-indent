import { foldedRanges, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import {
    countColumn,
    MapMode,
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
const TASK_LIST_CHECKBOX_PATTERN = /\[[ xX]\]/;
const INDENT_PREFIX_MARK_NODES = new Set(['QuoteMark', 'ListMark', 'TaskMarker']);
const INDENT_EXCLUDED_NODES = new Set(['CodeBlock', 'FencedCode', 'CodeInfo', 'HorizontalRule']);
const MEASUREMENT_EPSILON = 0.25;

const measurementsChanged = StateEffect.define<void>();

interface MeasurementTarget {
    fallbackKey: string;
    to: number;
}

interface LineMeasurement {
    basePadding: number;
    fallbackKey: string;
    width: number;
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
        element.className = 'cm-tab';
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

function addTabReplacementDecorations(
    builder: RangeSetBuilder<Decoration>,
    line: Line,
    prefix: string,
    view: EditorView
): void {
    const characterWidth = view.defaultCharacterWidth / view.scaleX;

    for (let index = 0; index < prefix.length; index++) {
        if (prefix[index] === '\t') {
            const width = getTabReplacementWidth(prefix.slice(0, index), view.state.tabSize, characterWidth);
            builder.add(line.from + index, line.from + index + 1, Decoration.replace({ widget: new TabWidget(width) }));
        }
    }
}

function estimatePrefixWidth(prefix: string, view: EditorView): number {
    const characterWidth = view.defaultCharacterWidth / view.scaleX;
    let width = 0;

    for (let index = 0; index < prefix.length; index++) {
        width +=
            prefix[index] === '\t'
                ? getTabReplacementWidth(prefix.slice(0, index), view.state.tabSize, characterWidth)
                : characterWidth;
    }

    return width;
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

function readBasePaddingLeft(lineElement: HTMLElement, fallbackPaddingLeft: number): number {
    const inlinePaddingLeft = lineElement.classList.contains(WRAPPED_LINE_CLASS) ? lineElement.style.paddingLeft : '';
    if (inlinePaddingLeft) {
        lineElement.style.paddingLeft = '';
    }

    const paddingLeft = Number.parseFloat(getComputedStyle(lineElement).paddingLeft);

    if (inlinePaddingLeft) {
        lineElement.style.paddingLeft = inlinePaddingLeft;
    }

    return Number.isFinite(paddingLeft) ? paddingLeft : fallbackPaddingLeft;
}

function findUndecoratedLineWithClassKey(view: EditorView, classKey: string): HTMLElement | null {
    for (const candidate of view.contentDOM.querySelectorAll<HTMLElement>(`.cm-line:not(.${WRAPPED_LINE_CLASS})`)) {
        if (getLineClassKey(candidate) === classKey) {
            return candidate;
        }
    }

    return null;
}

/**
 * Returns the base padding for a line's class list, reading the DOM only on a cache miss.
 * Prefers an undecorated line with the same class list to avoid rewriting inline styles, which
 * CodeMirror's mutation observer reports; falls back to briefly clearing the inline style only
 * when every matching line is already decorated.
 */
function getCachedBasePaddingLeft(
    view: EditorView,
    lineElement: HTMLElement,
    classPaddings: Map<string, number>,
    fallbackPaddingLeft: number
): number {
    const classKey = getLineClassKey(lineElement);
    const cached = classPaddings.get(classKey);
    if (cached !== undefined) {
        return cached;
    }

    const sampleLine =
        lineElement.classList.contains(WRAPPED_LINE_CLASS) && lineElement.style.paddingLeft
            ? (findUndecoratedLineWithClassKey(view, classKey) ?? lineElement)
            : lineElement;
    const paddingLeft = readBasePaddingLeft(sampleLine, fallbackPaddingLeft);
    classPaddings.set(classKey, paddingLeft);
    return paddingLeft;
}

function getLinePaddingLeft(view: EditorView, classPaddings: Map<string, number>, fallbackPaddingLeft: number): number {
    const lineElement =
        view.contentDOM.querySelector<HTMLElement>('.cm-line[class="cm-line"]') ??
        view.contentDOM.querySelector<HTMLElement>(`.cm-line:not(.${WRAPPED_LINE_CLASS})`) ??
        view.contentDOM.querySelector<HTMLElement>('.cm-line');
    if (!lineElement) {
        return fallbackPaddingLeft;
    }

    return getCachedBasePaddingLeft(view, lineElement, classPaddings, fallbackPaddingLeft);
}

function resolveLineBasePadding(
    view: EditorView,
    position: number,
    classPaddings: Map<string, number>,
    defaultPaddingLeft: number
): number {
    const lineElement = getLineElementAt(view, position);
    if (!lineElement) {
        return defaultPaddingLeft;
    }

    return getCachedBasePaddingLeft(view, lineElement, classPaddings, defaultPaddingLeft);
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

function hasSignificantChange(previous: number | null | undefined, next: number): boolean {
    return previous === null || previous === undefined || Math.abs(previous - next) > MEASUREMENT_EPSILON;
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

class WrappedLineIndentPlugin implements PluginValue {
    public decorations: DecorationSet = Decoration.none;

    private destroyed = false;

    // Exact measurements by line start, moved through document changes so edits keep them.
    private measuredLines = new Map<number, LineMeasurement>();

    private readonly fallbackPrefixWidths = new Map<string, number>();

    // Base padding by line class list. Kept across document edits; cleared when styles may change.
    private readonly basePaddingsByClass = new Map<string, number>();

    private readonly visibleTargets = new Map<number, MeasurementTarget>();

    // One request object, so CodeMirror runs at most one measurement per measure cycle.
    private readonly measureRequest = {
        read: (view: EditorView) => (this.destroyed ? null : this.measurePrefixes(view)),
        write: (result: ReturnType<WrappedLineIndentPlugin['measurePrefixes']> | null): void => {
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

    private defaultLinePadding: number | null = null;

    private linePaddingStale = true;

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
            this.fallbackPrefixWidths.clear();
            this.linePaddingStale = true;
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
        const isOwnRefresh = update.transactions.some((transaction) =>
            transaction.effects.some((effect) => effect.is(measurementsChanged))
        );
        if (!isOwnRefresh) {
            this.incompleteMeasurementRefreshSpent = false;
        }

        if (!isOwnRefresh || metricsChanged) {
            this.remeasureVisibleLines = true;
        }

        if (update.geometryChanged) {
            this.linePaddingStale = true;
        }

        if (metricsChanged || mayChangeLineStyles(update)) {
            this.basePaddingsByClass.clear();
        }

        const shouldRebuildDecorations =
            update.docChanged ||
            update.viewportChanged ||
            metricsChanged ||
            isOwnRefresh ||
            syntaxTree(update.startState) !== syntaxTree(update.state) ||
            foldedRanges(update.startState) !== foldedRanges(update.state);

        if (shouldRebuildDecorations) {
            this.decorations = this.buildDecorations();
        }

        this.requestMeasure();
    }

    public destroy(): void {
        this.destroyed = true;
        this.clearMeasurementCaches();
    }

    private clearMeasurementCaches(): void {
        this.visibleTargets.clear();
        this.measuredLines.clear();
        this.fallbackPrefixWidths.clear();
        this.basePaddingsByClass.clear();
        this.linePaddingStale = true;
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
        const measured = this.getMeasuredLine(line.from, fallbackKey);
        this.visibleTargets.set(line.from, { fallbackKey, to: prefixTo });

        // Prefer exact line measurements, then a recent equivalent-prefix width, then an estimate.
        const fallbackWidth = this.fallbackPrefixWidths.get(fallbackKey);
        let decorationWidth = measured?.width ?? fallbackWidth;
        if (decorationWidth === undefined && this.defaultLinePadding !== null) {
            decorationWidth = estimatePrefixWidth(prefix, this.view);
        }

        if (decorationWidth !== undefined && decorationWidth > 0) {
            const linePaddingLeft = measured?.basePadding ?? this.defaultLinePadding ?? 0;
            builder.add(line.from, line.from, createLineDecoration(decorationWidth, linePaddingLeft));
        }

        addTabReplacementDecorations(builder, line, prefix, this.view);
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
        if (hasTargetsToMeasure || this.linePaddingStale) {
            this.view.requestMeasure(this.measureRequest);
        }
    }

    private applyMeasurements(result: ReturnType<WrappedLineIndentPlugin['measurePrefixes']>): void {
        this.defaultLinePadding = resolveMeasuredValue(this.defaultLinePadding ?? undefined, result.linePaddingLeft);
        this.linePaddingStale = false;
        let changed = false;

        for (const { basePadding, fallbackKey, from, width } of result.lines) {
            const previous = this.getMeasuredLine(from, fallbackKey);
            const nextWidth = resolveMeasuredValue(previous?.width, width);
            const nextBasePadding = resolveMeasuredValue(previous?.basePadding, basePadding);
            if (!previous || nextWidth !== previous.width || nextBasePadding !== previous.basePadding) {
                this.measuredLines.set(from, { basePadding: nextBasePadding, fallbackKey, width: nextWidth });
                changed = true;
            }

            if (hasSignificantChange(this.fallbackPrefixWidths.get(fallbackKey), width)) {
                this.fallbackPrefixWidths.set(fallbackKey, width);
            }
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
    private measurePrefixes(view: EditorView) {
        const remeasureAll = this.remeasureVisibleLines;
        this.remeasureVisibleLines = false;
        const measuredWidths: { fallbackKey: string; from: number; width: number }[] = [];
        let needsRetry = false;

        // Read all prefix coordinates before resolving base paddings, so cache-miss style toggles
        // in `readBasePaddingLeft` never invalidate layout before later `coordsAtPos` calls.
        for (const [from, target] of this.visibleTargets) {
            if (!remeasureAll && this.getMeasuredLine(from, target.fallbackKey)) {
                continue;
            }
            const startCoords = view.coordsAtPos(from, 1);
            const endCoords = view.coordsAtPos(target.to, -1);

            if (!startCoords || !endCoords) {
                needsRetry = true;
                continue;
            }

            const width = (endCoords.left - startCoords.left) / view.scaleX;
            if (width <= 0) {
                needsRetry = true;
                continue;
            }

            measuredWidths.push({ fallbackKey: target.fallbackKey, from, width });
        }

        const linePaddingLeft = getLinePaddingLeft(view, this.basePaddingsByClass, this.defaultLinePadding ?? 0);
        const lines = measuredWidths.map(({ fallbackKey, from, width }) => ({
            basePadding: resolveLineBasePadding(view, from, this.basePaddingsByClass, linePaddingLeft),
            fallbackKey,
            from,
            width,
        }));

        return {
            linePaddingLeft,
            lines,
            needsRetry,
        };
    }
}

export const wrappedLineIndentExtension = ViewPlugin.fromClass(WrappedLineIndentPlugin, {
    decorations: (plugin) => plugin.decorations,
    provide: () =>
        EditorView.theme({
            // Inline blocks, such as Joplin's hidden markup, inherit the line's negative
            // text-indent, which shifts their glyphs and distorts coordsAtPos.
            // :where() keeps specificity low so widgets can still set their own indent.
            [`& :where(.${WRAPPED_LINE_CLASS} *)`]: { textIndent: '0' },
        }),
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
