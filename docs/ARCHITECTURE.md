A CodeMirror 6 `ViewPlugin` that implements hanging indentation by measuring rendered Markdown line prefixes and applying offset CSS decorations.

---

### 1. Core Mechanism

Wrapped visual lines align with the end of a Markdown prefix through a line decoration with two complementary CSS properties:

- **`padding-left`**: `PrefixWidth + BasePadding`
- **`text-indent`**: `-PrefixWidth`

This keeps the first visual line at the editor margin while wrapped visual lines start after the Markdown prefix.

The extension resets `text-indent` on all descendants of decorated lines (at zero specificity via `:where()`). Inline blocks such as Joplin's scaled `.cm-hidden` markup otherwise inherit the negative line indent, shifting their glyph coordinates and inflating measured prefix widths.

To ensure accurate values for the indentation padding, the plugin measures the exact rendered pixel width of each line's prefix (list marker, blockquote chevron, whitespace, etc.) from the DOM.

### 2. Prefix Detection and Decoration Lifecycle

- **Visible range scan**: `buildDecorations` scans `view.visibleRanges`, finds each visible line's prefix with `findIndentPrefix`, and decorates lines with prefixes.
- **Prefix detection**: `findIndentPrefix` walks the leading run of whitespace and `QuoteMark`, `ListMark`, and `TaskMarker` syntax nodes, returning the raw prefix text used for measurement. Lines the parser has not reached yet (`syntaxTreeAvailable` is false) get no prefix; the syntax tree change rebuild decorates them once CodeMirror's background parse catches up. Without a Markdown language, no lines are decorated.
- **Line measurement keys**: Exact measurements are keyed by line start and store the normalized prefix they were measured for. Document changes move the keys with `mapLineMeasurements`, so lines shifted by an edit keep their measurement; a lookup whose prefix no longer matches is a miss.
- **Syntax exclusions**: Lines inside `CodeBlock`, `FencedCode`, `CodeInfo`, or `HorizontalRule` syntax nodes are skipped.
- **Visible remeasurement**: `buildDecorations` runs only when the document, viewport, syntax tree, folded ranges, metrics, or measured widths change, recording all visible prefixed lines in `visibleTargets`. Every other editor update keeps the existing `DecorationSet` and still queues a remeasurement of `visibleTargets`; the plugin's own `measurementsChanged` refresh queues only lines that have no measurement yet.
- **Long first words**: The text after a prefix, up to its first natural break opportunity (whitespace, hyphen, or CJK character), gets a mark with `word-break: break-all`. Without it, a word or URL too long for the row wraps at the prefix's trailing space and drops below its marker. Later text keeps the normal wrapping rules. The decorations use `Prec.high` so this mark nests inside Joplin's inline code span instead of splitting it, which would break its border.
- **Tab replacement**: Tabs in measured prefixes are replaced with `TabWidget` instances that provide stable, measurable tab widths.

### 3. Measurement Pipeline

Measurements run through CodeMirror's `view.requestMeasure` read/write phases:

- **Read phase (`measurePrefixes`)**: For each pending visible line, first reads `view.coordsAtPos` at the prefix start and end (computing `(endCoords.left - startCoords.left) / view.scaleX`) and any tab widget fonts. Only after all prefix reads complete does it resolve each measured line's base padding by its line class list, so cache-miss style toggles never invalidate layout for later coordinate reads. On a cache miss for a decorated line, it temporarily clears the line's inline `padding-left` to read the base padding. Results are cached in `basePaddingsByClass` across measure cycles so the DOM is only read for unseen class lists. Edits alone do not clear the cache (CodeMirror reports every edit as a geometry change, but edits cannot restyle a class list). It is cleared on reconfiguration, geometry changes without an edit, metric changes, and full-document replacement. CodeMirror reports a geometry change without an edit after any measure pass that changes line heights, such as after an edit adds a line or re-wraps text, or after the plugin's own refresh changes wrapping, so in practice the cache often lasts only until the next such pass.
- **Write phase**: Stores successful prefix widths and per-line base paddings in `measuredLines`, updates `fallbackMeasurements`, and queues a deduplicated microtask to dispatch `measurementsChanged` when any value changes beyond the measurement epsilon. The microtask runs after CodeMirror leaves its write phase, allowing widths to be applied before paint without waiting for another animation frame. Queued refreshes do nothing after plugin destruction.
- **Live measurement queue**: The plugin registers one persistent measure request. Its read phase measures whatever `visibleTargets` holds at that moment (all visible lines when `remeasureVisibleLines` is set, or only unmeasured lines otherwise). CodeMirror runs the read phase after every plugin update, so the targets always match the current state and no snapshot or stale-document check is needed.
- **Pending remeasurement**: `remeasureVisibleLines` stays set from an update until a read phase has run, so the plugin's own refresh cannot drop a full remeasurement that is still queued.
- **Retry logic**: Temporarily unavailable coordinates or line elements schedule one deferred refresh. Later refreshes come from the next editor update.

### 4. Tab vs. Space Handling

Tabs and spaces are measured as rendered layout:

- **Spaces**: Exact prefix widths are measured directly through character coordinates.
- **Tabs**: Replaced by `TabWidget` with a width from `getTabReplacementWidth`: the tab's columns to the next tab stop (`view.state.tabSize`) times a space width. Browsers place native tab stops at `tab-size` × the width of a space (including letter and word spacing) in the tab's font, so `measureSpaceWidth` measures a space in the widget's computed font with a canvas. In proportional fonts that is much narrower than `view.defaultCharacterWidth`, which averages a run of text. Prefixes without a measured space width yet (`tabSpaceWidth` in `measuredLines` and `fallbackMeasurements`) use `view.defaultCharacterWidth / view.scaleX`.
- **Rendered tab width**: `coordsAtPos` measures the prefix with the tab widgets in place, so measured widths include the widget widths.
- **Same-pass tab correction**: `measurePrefix` measures the space width in the same read phase as the prefix. When it differs from the width the current widgets were sized with (`MeasurementTarget.tabSpaceWidth`), the measured prefix width is corrected by `tabColumns` × the difference, so resized widgets don't need another measure pass.

### 5. Caching and Fallbacks

- **`measuredLines`**: Exact per-visible-line prefix widths and base paddings keyed by line start, each tagged with its normalized prefix text.
- **`fallbackMeasurements`**: The latest prefix width and base padding for each normalized prefix text, shown on lines without their own measurement (lines scrolling into view, new lines, changed prefixes). Task checkbox states (`[ ]`, `[x]`, `[X]`) share a fallback key.
- **Fallback order**: Decorations use the line's own measurement first, then the fallback measurement. A prefix that has never been measured stays undecorated until its measurement's refresh, which the microtask applies before paint.
- **Measurement queueing**: Every update other than the plugin's own refresh queues `coordsAtPos` measurement for all visible prefixed lines; the own refresh queues only lines without an exact measurement.
- **Invalidation**: `measuredLines` is mapped through document changes (dropping lines whose first character was deleted), preserved across rebuilds for still-visible lines whose prefix still matches, then pruned for non-visible lines. `fallbackMeasurements` is kept across edits, selection, focus, viewport, and geometry changes, and cleared when the measurement signature changes or the whole document is replaced.
- **`measurementSignature`**: Tracks `defaultCharacterWidth`, `defaultLineHeight`, `scaleX`, `scaleY`, and `tabSize` for font, zoom, scale, and tab metric changes.

### 6. Reactivity

Prefix rendering can change without the document changing: Joplin reveals markup at the cursor and, since 3.7, toggles it on mouseup through a transaction carrying only a private state effect. The plugin therefore remeasures all visible prefixed lines on every update other than its own refresh, while gating `buildDecorations` so pure selection, focus, or foreign-effect updates do not rebuild the `DecorationSet` unless a measured width or base padding actually changes.

The plugin's own `measurementsChanged` refresh is the exception. It only applies widths that were just measured, so it queues measurement only for lines that still have none (and for all lines if the measurement signature changed in the same update). Remeasuring everything after it could loop.

### 7. Build and Packaging

`npm run dist` typechecks, then delegates bundling and packaging to the shared `@bwat47/joplin-plugin-scripts` dev dependency, which uses esbuild to produce `dist/` and the `.jpl` in `publish/`. Build behavior lives in that package rather than in local scripts.

`plugin.config.json` registers `contentScript/cm6IndentPlugin.ts` as an `extraScripts` entry. The content script keeps Joplin's CodeMirror and Lezer libraries external.
