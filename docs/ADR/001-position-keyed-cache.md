# ADR: Wrapped Line Indent — Position-Keyed Cache with Prefix Fallback

**Status:** Accepted  
**Date:** 2026-05-03  
**Component:** `wrappedLineIndentExtension` (`WrappedLineIndentPlugin`)

---

## Context

Soft-wrapped lines need a hanging indent aligned past any list marker, blockquote chevron, task checkbox, or leading whitespace. This requires the _pixel width_ of each line's prefix, which cannot be computed from text alone — it depends on font rendering, DPR, zoom, tab size, and inline widgets.

---

## Decision

A **position-keyed primary cache** (keyed by `line.from`, each entry tagged with its normalized prefix text) combined with a **prefix-keyed fallback cache** (keyed by normalized prefix text, with task-list checkboxes canonicalized to `[ ]`). See the 2026-12-12 amendment for how primary keys follow edits.

---

## Alternatives Considered

### Option A — Prefix-text-only cache (rejected)

Key measurements solely by normalized prefix string; any line sharing a prefix reuses the cached width.

**Advantages:** Simpler; measurements survive scrolling without re-measurement.

**Problems:**

- Two lines with identical prefix text can render at different pixel widths (e.g. if markup is hidden/revealed on one line), producing incorrect indentation.
- No way to force re-measurement of a specific line without invalidating all lines sharing that prefix.
- Together, these problems significantly complicate this approach due to interactions with Joplin's markup rendering (where markdown can be conditionally revealed based on cursor position).

### Option B — Position-keyed cache with prefix fallback (chosen)

Key the primary cache by `${line.from}:${prefix.text}`; maintain a secondary cache keyed by normalized prefix text as a fallback.

---

## Rationale

### Correctness of position-based keying

Each line gets its own measurement. Lines sharing a prefix string but differing in rendered width — due to surrounding inline widgets (hidden markup), font shaping, or sub-pixel positioning — receive independent, correct values.

Concrete example: clicking into a task list item expands a rendered checkbox back to raw `- [ ]` markdown. A prefix-only cache would force all inactive items (rendered checkboxes, narrower) to adopt the wider width of the active raw-text line. Position keying gives the active line its own independent measurement, leaving others unaffected.

### Why the fallback cache is load-bearing, not just a first-render optimization

Every edit shifts `line.from` for all lines after the edit point, causing a simultaneous primary-cache miss for every visible post-edit line on every keystroke. Without the fallback, those lines fall back to a character-width estimate and snap to the exact width when the measurement round-trip completes — visibly jarring in documents with many list items.

The fallback cache's key is position-independent, so it survives `line.from` shifts. Even though the primary cache misses for all shifted lines, the fallback immediately provides the previous measurement, applying the decoration on the same frame as the edit. The round-trip still runs, but in ordinary edits the fallback value is already correct, so there is nothing to snap.

The two caches are complementary: **the primary cache provides per-line correctness; the fallback cache provides the stability the primary cache structurally cannot.** The `TASK_LIST_CHECKBOX_PATTERN` normalization (`[x]`/`[X]` → `[ ]`) ensures checked and unchecked task items share a fallback entry, preventing a blank frame while direct measurement catches up.

### Performance

Decoration rebuilding iterates only visible lines (`O(V)`, not `O(N)`), so even a 50,000-line document incurs no more work per keystroke than the viewport requires.

### Controlled cache growth

`pruneMeasurementCaches` removes per-line primary cache entries (each holding the line's width and base padding) for lines no longer visible after each `buildDecorations` call. The fallback cache is intentionally not pruned — it's small (one entry per distinct prefix pattern) and serves as the warm-start approximation for lines re-entering the viewport.

### Explicit invalidation

The `measurementSignature` — a composite of `defaultCharacterWidth`, `defaultLineHeight`, `scaleX`, `scaleY`, and `tabSize` — is checked on every update. When it changes, the fallback cache is cleared and visible lines are remeasured. Existing primary measurements are kept until replacements arrive, so decorations don't disappear mid-transition. This handles font changes, zoom, and DPR shifts explicitly.

### Live measurement queue

The plugin registers one persistent measure request whose read phase measures whatever `visibleTargets` holds at that moment (all visible lines when `remeasureVisibleLines` is set, or only unmeasured lines otherwise). CodeMirror runs the read phase after every plugin update, so the targets always match the current document and viewport, and pixel widths from an old layout cannot be applied to a new document state.

### Remeasuring visible lines

Every editor update sets `remeasureVisibleLines` so all visible prefixed lines in `visibleTargets` are remeasured regardless of primary cache state, because Joplin can change how a prefix renders without changing the document. Only the plugin's own `measurementsChanged` refresh is limited to lines without a measurement, so applying measured widths cannot start another round.

### Single retry budget

When `coordsAtPos` returns null (layout not yet stable), `needsRetry` is set and the cycle repeats. `incompleteMeasurementRefreshSpent` limits this to one retry per editor update that is not the plugin's own refresh, preventing infinite refresh loops.

---

## Consequences

**Positive:**

- Each line receives an independently correct indentation measurement.
- Per-keystroke flicker across all post-edit lines is eliminated by the fallback cache.
- Memory usage is bounded by viewport size for the primary cache.
- Cache invalidation is explicit and auditable via `measurementSignature` and `clearMeasurementCaches`.

**Negative:**

- Lines scrolling off-screen lose their primary cache entry and require a re-measurement round-trip on return (covered by the fallback, but a cost prefix-only caching doesn't incur).
- The fallback cascade (own measurement, then fallback measurement) in `addDecorationsForLine` must be understood by maintainers. Incorrect changes to cache key normalization (e.g. the checkbox pattern) can silently reintroduce flicker.

---

## Amendment (2026-12-12): primary keys follow edits

Primary cache keys are now mapped through each document change (`mapLineMeasurements`), so lines shifted by an edit keep their exact measurement instead of missing on every keystroke. A line start follows the text after it, and starts whose first character is deleted are dropped. A lookup also requires the stored prefix to match, so a line whose prefix was edited is measured again.

This narrows the fallback cache's role described under "Why the fallback cache is load-bearing". Since measured widths are applied in a microtask before paint (v1.2.1), a fallback miss no longer shows as a visible snap. The fallback now matters for:

- Lines scrolling into the viewport, whose primary entries were pruned. A missing or wrong width there changes line heights above CodeMirror's scroll anchor, after its measure loop has already corrected the scroll position.
- New lines and changed prefixes, such as a split list item or an indent change.

The character-width estimate that used to back the fallback for never-measured prefixes was removed for the same reason: its value never reached the screen. The fallback cache now stores base padding alongside width, which also removed the shared default line padding the estimate needed.

Before this change, every keystroke left the visible lines below the edit without a primary entry, so each remeasure reported a change and dispatched a `measurementsChanged` refresh. Mapped keys let that remeasure confirm the existing values without a refresh.
