import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { codeFolding, foldEffect, forceParsing, syntaxTreeAvailable, unfoldEffect } from '@codemirror/language';
import { Compartment, EditorState, StateEffect, type ChangeSpec, type Extension } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import { vi, type MockInstance } from 'vitest';

import type { CodeMirrorControl } from 'api/types';
import {
    default as createContentScript,
    findIndentPrefix,
    getLineDecorationStyle,
    getTabReplacementWidth,
    isFullDocumentReplace,
    wrappedLineIndentExtension,
} from './cm6IndentPlugin';

type MeasurableEditorView = EditorView & {
    measure(flush?: boolean): void;
};

const createView = (doc: string, extensions: Extension[] = []): EditorView => {
    const parent = document.createElement('div');
    document.body.append(parent);

    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc,
            extensions: [markdown({ base: markdownLanguage }), ...extensions, wrappedLineIndentExtension],
        }),
    });
    for (const lineElement of view.dom.querySelectorAll<HTMLElement>('.cm-line')) {
        lineElement.style.paddingLeft = '10px';
    }

    return view;
};

const createTransaction = (doc: string, changes?: ChangeSpec) => {
    const state = EditorState.create({ doc });
    return state.update({ changes });
};

const prefixTexts = (doc: string): (string | null)[] => {
    const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
    return Array.from({ length: state.doc.lines }, (_, index) => findIndentPrefix(state, state.doc.line(index + 1)));
};

describe('wrappedLineIndentExtension', () => {
    let nextFrameId: number;
    let microtaskCallbacks: VoidFunction[];
    let coordsAtPosSpy: MockInstance<EditorView['coordsAtPos']>;
    // jsdom has no canvas, so space widths are unavailable unless a test provides a context.
    let getContextSpy: MockInstance<() => Partial<CanvasRenderingContext2D> | null>;
    let styleElement: HTMLStyleElement;

    const flushMicrotasks = () => {
        while (microtaskCallbacks.length > 0) {
            microtaskCallbacks.shift()!();
        }
    };

    const flushMeasureCycle = (view: EditorView) => {
        (view as MeasurableEditorView).measure(false);
        flushMicrotasks();
    };

    beforeEach(() => {
        nextFrameId = 1;
        microtaskCallbacks = [];
        vi.stubGlobal('queueMicrotask', (callback: VoidFunction): void => {
            microtaskCallbacks.push(callback);
        });

        vi.stubGlobal('requestAnimationFrame', (): number => nextFrameId++);
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        coordsAtPosSpy = vi.spyOn(EditorView.prototype, 'coordsAtPos').mockImplementation((position) => {
            const left = position * 8;
            return { left, right: left, top: 0, bottom: 16 };
        });

        getContextSpy = (
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext') as unknown as typeof getContextSpy
        ).mockReturnValue(null);

        styleElement = document.createElement('style');
        styleElement.textContent = '.cm-editor .cm-line { padding-left: 10px !important; }';
        document.head.append(styleElement);
    });

    afterEach(() => {
        coordsAtPosSpy.mockRestore();
        getContextSpy.mockRestore();
        styleElement.remove();
        document.body.replaceChildren();
        vi.unstubAllGlobals();
    });

    it('registers the wrapped-line indent extension with the plugin', () => {
        const extensionGroups: unknown[] = [];
        const codeMirrorWrapper: CodeMirrorControl = {
            cm6: { EditorView },
            addExtension: (extension) => {
                extensionGroups.push(extension);
            },
            editor: {},
            supportsCommand: vi.fn(),
            execCommand: vi.fn(),
            registerCommand: vi.fn(),
            joplinExtensions: {
                completionSource: vi.fn(),
                enableLanguageDataAutocomplete: { of: vi.fn() },
                noteIdFacet: {},
                setNoteIdEffect: {},
            },
        };

        createContentScript().plugin(codeMirrorWrapper);

        expect(extensionGroups).toHaveLength(1);
        expect(extensionGroups[0]).toBe(wrappedLineIndentExtension);
    });

    it('decorates list lines using measured editor padding and prefix width', () => {
        const view = createView('- item with wrapped content');

        flushMeasureCycle(view);

        const lineElement = view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent');
        expect(lineElement?.style.paddingLeft).toBe('26px');
        expect(lineElement?.style.textIndent).toBe('-16px');

        view.destroy();
    });

    it('does not compound wrapped indent padding when all visible lines are decorated', () => {
        const view = createView('- first item\n- second item');
        flushMeasureCycle(view);

        // Force the base padding to be read again while every visible line carries inline padding.
        const plugin = view.plugin(wrappedLineIndentExtension) as unknown as {
            basePaddingsByClass: Map<string, number>;
            remeasureVisibleLines: boolean;
            requestMeasure(): void;
        };
        plugin.basePaddingsByClass.clear();
        plugin.remeasureVisibleLines = true;
        plugin.requestMeasure();
        flushMeasureCycle(view);

        const lineElements = [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')];
        expect(lineElements.map((lineElement) => lineElement.style.paddingLeft)).toEqual(['26px', '26px']);

        view.destroy();
    });

    it('keeps separate widths for visible and hidden block quote markers', () => {
        const view = createView('> - active item\n> - hidden item');
        const firstLine = view.state.doc.line(1);
        const secondLine = view.state.doc.line(2);

        coordsAtPosSpy.mockImplementation((position) => {
            if (position <= firstLine.to) {
                const left = (position - firstLine.from) * 8;
                return { left, right: left, top: 0, bottom: 16 };
            }

            const left = (position - secondLine.from) * 4;
            return { left, right: left, top: 16, bottom: 32 };
        });

        flushMeasureCycle(view);

        const lineElements = [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')];
        expect(lineElements.map((lineElement) => lineElement.style.paddingLeft)).toEqual(['42px', '26px']);
        expect(lineElements.map((lineElement) => lineElement.style.textIndent)).toEqual(['-32px', '-16px']);

        view.destroy();
    });

    it('remeasures block quote prefixes when selection changes marker visibility state', () => {
        const view = createView('> - first quoted item\n> - second quoted item');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const hasSelectionOnLine = view.state.selection.ranges.some(
                (range) => range.from <= line.to && range.to >= line.from
            );
            const characterWidth = hasSelectionOnLine ? 8 : 4;
            const left = position <= line.from + 1 ? 0 : 4 * characterWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        view.dispatch({ selection: { anchor: view.state.doc.line(1).from, head: view.state.doc.line(2).to } });
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['42px', '42px']);

        view.dispatch({ selection: { anchor: view.state.doc.line(2).to } });
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['26px', '42px']);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.textIndent)
        ).toEqual(['-16px', '-32px']);

        view.destroy();
    });

    it('remeasures block quote prefixes when marker visibility changes via an effect-only transaction', () => {
        // Joplin >= 3.7 toggles render-markup visibility on mouseup through a transaction
        // that carries only a private state effect, without a selection or document change.
        const toggleMarkupEffect = StateEffect.define();
        const view = createView('> - quoted item');
        let markupRevealed = false;
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const characterWidth = markupRevealed ? 8 : 4;
            const left = position <= line.from + 1 ? 0 : 4 * characterWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('26px');

        markupRevealed = true;
        view.dispatch({ effects: toggleMarkupEffect.of(null) });
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('42px');

        markupRevealed = false;
        view.dispatch({ effects: toggleMarkupEffect.of(null) });
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('26px');

        view.destroy();
    });

    it('keeps block quote lines decorated while remeasuring a new selection state', () => {
        const view = createView('> - first quoted item');
        let measuredPrefixWidth = 16;
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const left = position <= line.from + 1 ? 0 : measuredPrefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('26px');

        view.dispatch({ selection: { anchor: view.state.doc.line(1).to } });

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('26px');

        measuredPrefixWidth = 28;
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('38px');

        view.destroy();
    });

    it('applies the latest block quote selection state when selection changes again before measurement runs', () => {
        const view = createView('> - first quoted item\n> - second quoted item');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const hasSelectionOnLine = view.state.selection.ranges.some(
                (range) => range.from <= line.to && range.to >= line.from
            );
            const characterWidth = hasSelectionOnLine ? 8 : 4;
            const left = position <= line.from + 1 ? 0 : 4 * characterWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);

        view.dispatch({ selection: { anchor: view.state.doc.line(1).from, head: view.state.doc.line(2).to } });
        view.dispatch({ selection: { anchor: view.state.doc.line(2).to } });

        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['26px', '42px']);

        view.destroy();
    });

    it('remeasures task list prefixes when selection changes checkbox visibility state', () => {
        const view = createView('- [ ] first task\n- [ ] second task');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const prefixTo = line.from + '- [ ] '.length;
            const hasSelectionInPrefix = view.state.selection.ranges.some(
                (range) => range.from <= prefixTo && range.to >= line.from
            );
            const prefixWidth = hasSelectionInPrefix ? 48 : 24;
            const left = position <= line.from + 1 ? 0 : prefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        view.dispatch({ selection: { anchor: view.state.doc.line(1).from, head: view.state.doc.line(2).to } });
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['58px', '58px']);

        view.dispatch({ selection: { anchor: view.state.doc.line(2).to } });
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['34px', '34px']);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.textIndent)
        ).toEqual(['-24px', '-24px']);

        view.destroy();
    });

    it('keeps rendered task checkbox width when the cursor is in task text', () => {
        const view = createView('\n- [ ] first task');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const prefixTo = line.from + '- [ ] '.length;
            const hasSelectionInPrefix = view.state.selection.ranges.some(
                (range) => range.from <= prefixTo && range.to >= line.from
            );
            const prefixWidth = hasSelectionInPrefix ? 48 : 24;
            const left = position <= line.from + 1 ? 0 : prefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('34px');

        view.dispatch({ selection: { anchor: view.state.doc.line(2).from + '- [ ] first'.length } });
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('34px');
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.textIndent).toBe('-24px');

        view.destroy();
    });

    it('remeasures rendered task checkbox width after toggling while raw markup was visible', () => {
        const view = createView('  - [ ] first task');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const checkboxFrom = line.from + '  - '.length;
            const checkboxTo = checkboxFrom + '[ ]'.length;
            const prefixTo = line.from + '  - [ ] '.length;
            const cursor = view.state.selection.main.head;
            const revealsCheckboxMarkup = cursor >= checkboxFrom && cursor <= checkboxTo;
            const prefixWidth = revealsCheckboxMarkup ? 56 : 32;
            let left = prefixWidth + 8;
            if (position <= line.from + 1) {
                left = 0;
            } else if (position <= prefixTo) {
                left = prefixWidth;
            }
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('42px');

        view.dispatch({ selection: { anchor: view.state.doc.line(1).from + '  - ['.length } });

        view.dispatch({
            changes: {
                from: view.state.doc.line(1).from + '  - ['.length,
                to: view.state.doc.line(1).from + '  - [ ]'.length,
                insert: 'x]',
            },
        });
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('66px');

        view.dispatch({ selection: { anchor: view.state.doc.line(1).from + '  - [x] '.length } });
        flushMeasureCycle(view);
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('42px');

        view.destroy();
    });

    it('keeps the revealed task line width when its checkbox is toggled', () => {
        const view = createView('- [ ] one\n- [ ] two\n- [ ] three');
        const paddings = (): string[] =>
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map(
                (line) => line.style.paddingLeft
            );

        // The line with the cursor shows raw markup, which is wider than a rendered checkbox.
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const head = view.state.selection.main.head;
            const prefixWidth = head >= line.from && head <= line.to ? 48 : 24;
            const left = position === line.from ? 0 : prefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(paddings()).toEqual(['58px', '34px', '34px']);

        view.dispatch({ changes: { from: 3, to: 4, insert: 'x' } });
        expect(paddings()).toEqual(['58px', '34px', '34px']);

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(paddings()).toEqual(['58px', '34px', '34px']);

        view.destroy();
    });

    it('uses task fallback width immediately after toggling checkbox markup', () => {
        const view = createView('  - [ ] first task');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const prefixWidth = line.text.startsWith('  - [x] ') ? 56 : 32;
            const left = position <= line.from + 1 ? 0 : prefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('42px');

        view.dispatch({
            changes: {
                from: view.state.doc.line(1).from + '  - ['.length,
                to: view.state.doc.line(1).from + '  - [ ]'.length,
                insert: 'x]',
            },
        });

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('42px');

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('66px');

        view.destroy();
    });

    it('keeps direct task measurements isolated per visible line', () => {
        const view = createView('- [ ] first task\n- [ ] second task');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const prefixWidth = line.number === 1 ? 40 : 24;
            const left = position <= line.from + 1 ? 0 : prefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['50px', '34px']);

        view.destroy();
    });

    it('uses fallback prefix width for a newly introduced matching prefix', () => {
        const view = createView('  - first item\nplain text');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const left = position <= line.from + 1 ? 0 : 40;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);

        view.dispatch({
            changes: {
                from: view.state.doc.line(2).from,
                insert: '  - ',
            },
        });

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['50px', '50px']);

        view.destroy();
    });

    it('preserves visible exact line measurements after same-prefix document edits', () => {
        const view = createView('  - first item');
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        const plugin = view.plugin(wrappedLineIndentExtension) as unknown as {
            fallbackMeasurements: Map<string, { basePadding: number; width: number }>;
            measuredLines: Map<number, { basePadding: number; fallbackKey: string; width: number }>;
        };
        expect(plugin.measuredLines.size).toBe(1);
        expect(plugin.fallbackMeasurements.size).toBe(1);

        view.dispatch({
            changes: { from: view.state.doc.line(1).to, insert: 'x' },
        });

        expect(plugin.measuredLines.size).toBe(1);
        expect(plugin.fallbackMeasurements.size).toBe(1);

        view.destroy();
    });

    it('does not refresh when an edit shifts measured lines without changing their widths', () => {
        const view = createView('- first item\n- second item\n- third item');
        flushMeasureCycle(view);

        const dispatchSpy = vi.spyOn(view, 'dispatch');
        view.dispatch({ changes: { from: view.state.doc.line(1).to, insert: 'x' } });
        dispatchSpy.mockClear();
        flushMeasureCycle(view);

        expect(dispatchSpy).not.toHaveBeenCalled();

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('keeps exact measurements with their lines across inserted and deleted lines', () => {
        const view = createView('  - first item\n  - second item\n  - third item');
        const secondLineFrom = view.state.doc.line(2).from;
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const offset = position - line.from;
            // The second line renders its prefix wider than the shared fallback width,
            // which the third line sets because it is measured last.
            const scale = line.from === secondLineFrom ? 12 : 8;
            return { left: offset * scale, right: offset * scale, top: 0, bottom: 16 };
        });
        flushMeasureCycle(view);
        coordsAtPosSpy.mockReturnValue(null);

        const paddings = () =>
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map(
                (line) => line.style.paddingLeft
            );

        // Enter at the start of the second line moves its measurement down with its content.
        view.dispatch({ changes: { from: secondLineFrom, insert: '\n' } });
        expect(paddings()).toEqual(['42px', '58px', '42px']);

        // Deleting the first line drops its measurement and shifts the rest up.
        view.dispatch({ changes: { from: 0, to: view.state.doc.line(2).from } });
        expect(paddings()).toEqual(['58px', '42px']);

        view.destroy();
    });

    it('clears cached measurements after a full document replacement', () => {
        const view = createView('  - first item');
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        const plugin = view.plugin(wrappedLineIndentExtension) as unknown as {
            fallbackMeasurements: Map<string, { basePadding: number; width: number }>;
            measuredLines: Map<number, { basePadding: number; fallbackKey: string; width: number }>;
        };
        expect(plugin.measuredLines.size).toBe(1);
        expect(plugin.fallbackMeasurements.size).toBe(1);

        view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: '  - replacement item' },
        });

        expect(plugin.measuredLines.size).toBe(0);
        expect(plugin.fallbackMeasurements.size).toBe(0);

        flushMeasureCycle(view);
        expect(plugin.measuredLines.size).toBe(1);
        expect(plugin.fallbackMeasurements.size).toBe(1);

        view.destroy();
    });

    it('prunes exact line measurements that are no longer visible', () => {
        const view = createView('  - first item');
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        const plugin = view.plugin(wrappedLineIndentExtension) as unknown as {
            measuredLines: Map<number, { basePadding: number; fallbackKey: string; width: number }>;
        };
        plugin.measuredLines.set(5, { basePadding: 6, fallbackKey: '  - ', width: 40 });

        view.dispatch({ changes: { from: view.state.doc.line(1).to, insert: '!' } });

        expect([...plugin.measuredLines.keys()]).toEqual([0]);

        view.destroy();
    });

    it('decorates a newly indented prefix in the measure cycle after the edit', () => {
        const view = createView('- item');
        flushMeasureCycle(view);

        view.dispatch({
            changes: { from: view.state.doc.line(1).from, insert: '  ' },
        });
        flushMeasureCycle(view);

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('42px');

        view.destroy();
    });

    it('uses the fallback measurement when one visible line is temporarily unavailable', () => {
        const view = createView('  - first item\n  - second item');
        const secondLine = view.state.doc.line(2);

        coordsAtPosSpy.mockImplementation((position) => {
            if (position >= secondLine.from && position <= secondLine.to) {
                return null;
            }

            const line = view.state.doc.lineAt(position);
            const left = position <= line.from + 1 ? 0 : 40;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['50px', '50px']);

        view.destroy();
    });

    it('keeps different direct task measurements instead of collapsing equivalent prefixes', () => {
        const view = createView('  - [ ] first task\n  - [ ] second task');
        let renderedMeasurementsDisagree = true;

        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            let prefixWidth = 56;

            if (renderedMeasurementsDisagree && line.number === 2 && position > line.from + 1) {
                prefixWidth = 32;
                renderedMeasurementsDisagree = false;
            }

            const left = position <= line.from + 1 ? 0 : prefixWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['66px', '42px']);

        view.destroy();
    });

    it('remeasures cached tab prefix widths when tab size changes', () => {
        const tabSize = new Compartment();
        // A top-level leading tab is an indented code block, so indent a list continuation instead.
        const view = createView('- item\n\tcontinuation paragraph', [tabSize.of(EditorState.tabSize.of(4))]);
        coordsAtPosSpy.mockImplementation((position) => {
            const left = position === view.state.doc.lineAt(position).from ? 0 : view.state.tabSize * 8;
            return { left, right: left, top: 0, bottom: 16 };
        });
        const continuationPadding = () =>
            view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')[1]?.style.paddingLeft;

        flushMeasureCycle(view);
        expect(continuationPadding()).toBe('42px');

        view.dispatch({ effects: tabSize.reconfigure(EditorState.tabSize.of(8)) });
        flushMeasureCycle(view);

        expect(continuationPadding()).toBe('74px');

        view.destroy();
    });

    it('sizes tab widgets to the font space width and corrects the prefix width in the same pass', () => {
        getContextSpy.mockReturnValue({ font: '', measureText: () => ({ width: 5 }) as TextMetrics });
        const view = createView('- parent\n\tcontinuation paragraph', [
            EditorState.tabSize.of(4),
            // jsdom computes only declared styles, so give the tab widget a font directly.
            EditorView.theme({ '.cm-tab': { font: '16px serif' } }),
        ]);
        // Render the tab prefix as wide as its widget currently is.
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const tab =
                line.number === 2 && position > line.from
                    ? view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent-tab')
                    : null;
            const left = tab ? Number.parseFloat(tab.style.width) : (position - line.from) * 8;
            return { left, right: left, top: 0, bottom: 16 };
        });
        const dispatchSpy = vi.spyOn(view, 'dispatch');

        flushMeasureCycle(view);

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent-tab')?.style.width).toBe('20px');
        expect(view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')[1]?.style.paddingLeft).toBe('30px');
        expect(dispatchSpy).toHaveBeenCalledTimes(1);

        // The remeasure with resized widgets confirms the corrected width.
        view.dispatch({ selection: { anchor: 0 } });
        dispatchSpy.mockClear();
        flushMeasureCycle(view);
        expect(dispatchSpy).not.toHaveBeenCalled();

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('coalesces measured widths into one microtask refresh without another animation frame', () => {
        const view = createView('- item');
        const dispatchSpy = vi.spyOn(view, 'dispatch');
        let width = 24;
        coordsAtPosSpy.mockImplementation((position) => {
            const left = position === 0 ? 0 : width;
            return { left, right: left, top: 0, bottom: 16 };
        });

        (view as MeasurableEditorView).measure(false);
        expect(dispatchSpy).not.toHaveBeenCalled();
        expect(microtaskCallbacks).toHaveLength(1);

        view.dispatch({ selection: { anchor: 3 } });
        width = 40;
        (view as MeasurableEditorView).measure(false);
        expect(microtaskCallbacks).toHaveLength(1);
        dispatchSpy.mockClear();

        flushMicrotasks();

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('50px');
        expect(view.plugin(wrappedLineIndentExtension)).not.toBeNull();

        view.destroy();
    });

    it('does not dispatch a queued microtask refresh after destruction', () => {
        const view = createView('- item');
        const dispatchSpy = vi.spyOn(view, 'dispatch');

        (view as MeasurableEditorView).measure(false);
        expect(microtaskCallbacks).toHaveLength(1);
        view.destroy();
        flushMicrotasks();

        expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('applies an exact measurement on the one deferred follow-up refresh', () => {
        const view = createView('> - item');
        const dispatchSpy = vi.spyOn(view, 'dispatch');
        let measurementAvailable = false;

        coordsAtPosSpy.mockImplementation((position) => {
            if (!measurementAvailable) {
                return null;
            }

            const line = view.state.doc.lineAt(position);
            const left = position <= line.from + 1 ? 0 : 44;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')).toBeNull();
        expect(dispatchSpy).toHaveBeenCalledTimes(1);

        measurementAvailable = true;
        flushMeasureCycle(view);

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('54px');
        expect(dispatchSpy).toHaveBeenCalledTimes(2);

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('converges to the latest selection state before a deferred follow-up refresh settles', () => {
        const view = createView('> - first quoted item\n> - second quoted item');
        let measurementAvailable = true;

        coordsAtPosSpy.mockImplementation((position) => {
            if (!measurementAvailable) {
                return null;
            }

            const line = view.state.doc.lineAt(position);
            const hasSelectionOnLine = view.state.selection.ranges.some(
                (range) => range.from <= line.to && range.to >= line.from
            );
            const characterWidth = hasSelectionOnLine ? 8 : 4;
            const left = position <= line.from + 1 ? 0 : 4 * characterWidth;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);
        flushMeasureCycle(view);

        measurementAvailable = false;
        view.dispatch({ selection: { anchor: view.state.doc.line(1).from, head: view.state.doc.line(2).to } });

        (view as MeasurableEditorView).measure(false);

        view.dispatch({ selection: { anchor: view.state.doc.line(2).to } });
        measurementAvailable = true;

        flushMicrotasks();
        flushMeasureCycle(view);
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['26px', '42px']);

        view.destroy();
    });

    it('stops self-refreshing after one incomplete follow-up measurement', () => {
        const view = createView('> - item');
        const dispatchSpy = vi.spyOn(view, 'dispatch');

        coordsAtPosSpy.mockImplementation(() => null);

        flushMeasureCycle(view);
        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')).toBeNull();

        flushMeasureCycle(view);
        expect(dispatchSpy).toHaveBeenCalledTimes(1);

        flushMeasureCycle(view);
        expect(dispatchSpy).toHaveBeenCalledTimes(1);

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('skips fenced and indented code blocks using markdown syntax parsing', () => {
        const view = createView(
            '- list item\n\n```\n- fenced code\n```\n\n    - indented code\n\n- another list item',
            [markdown()]
        );

        flushMeasureCycle(view);

        const decoratedLineNumbers = [...view.dom.querySelectorAll<HTMLElement>('.cm-line')]
            .map((lineElement, index) => (lineElement.classList.contains('cm-wrapped-line-indent') ? index + 1 : null))
            .filter((lineNumber): lineNumber is number => lineNumber !== null);

        expect(decoratedLineNumbers).toEqual([1, 9]);

        view.destroy();
    });

    it('skips horizontal rules using markdown syntax parsing', () => {
        const view = createView('- list item\n\n***\n* * *\n- - -\n\n* another list item', [markdown()]);

        flushMeasureCycle(view);

        const decoratedLineNumbers = [...view.dom.querySelectorAll<HTMLElement>('.cm-line')]
            .map((lineElement, index) => (lineElement.classList.contains('cm-wrapped-line-indent') ? index + 1 : null))
            .filter((lineNumber): lineNumber is number => lineNumber !== null);

        expect(decoratedLineNumbers).toEqual([1, 7]);

        view.destroy();
    });

    it('rebuilds decorations when parser state changes without a document change', () => {
        const view = createView(`- item\n\n${'plain paragraph\n\n'.repeat(400)}`, [markdown()]);

        flushMeasureCycle(view);

        const plugin = view.plugin(wrappedLineIndentExtension) as unknown as {
            buildDecorations(): unknown;
        };
        const buildDecorationsSpy = vi.spyOn(plugin, 'buildDecorations');

        expect(forceParsing(view, view.state.doc.length, 1000)).toBe(true);

        expect(buildDecorationsSpy).toHaveBeenCalledTimes(1);

        buildDecorationsSpy.mockRestore();
        view.destroy();
    });

    it('does not dispatch a refresh from a pending measure after plugin destruction', () => {
        const view = createView('- item');
        const dispatchSpy = vi.spyOn(view, 'dispatch');
        const plugin = view.plugin(wrappedLineIndentExtension);

        (plugin as unknown as { destroy(): void }).destroy();
        flushMeasureCycle(view);

        expect(dispatchSpy).not.toHaveBeenCalled();

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('divides measured prefix widths by view.scaleX', () => {
        const scaleXSpy = vi.spyOn(EditorView.prototype, 'scaleX', 'get').mockReturnValue(2);
        const view = createView('  - item');
        coordsAtPosSpy.mockImplementation((position) => {
            const left = position * 16;
            return { left, right: left, top: 0, bottom: 16 };
        });

        flushMeasureCycle(view);

        const lineElement = view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent');
        expect(lineElement?.style.paddingLeft).toBe('42px');
        expect(lineElement?.style.textIndent).toBe('-32px');

        scaleXSpy.mockRestore();
        view.destroy();
    });

    it('skips non-positive scaleX and non-positive corrected tab widths instead of caching invalid values', () => {
        const scaleXSpy = vi.spyOn(EditorView.prototype, 'scaleX', 'get').mockReturnValue(0);
        const view = createView('- parent\n\tcontinuation paragraph', [
            EditorState.tabSize.of(4),
            EditorView.theme({ '.cm-tab': { font: '16px serif' } }),
        ]);
        coordsAtPosSpy.mockImplementation(() => ({ left: 0, right: 0, top: 0, bottom: 16 }));

        flushMeasureCycle(view);

        expect(view.dom.querySelector('.cm-wrapped-line-indent')).toBeNull();
        const tabWidth = view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent-tab')?.style.width ?? '';
        expect(Number.isFinite(Number.parseFloat(tabWidth))).toBe(true);

        scaleXSpy.mockReturnValue(1);
        getContextSpy.mockReturnValue({ font: '', measureText: () => ({ width: 2 }) as TextMetrics });
        // Report a smaller rendered width than the initial widget width so the correction goes <= 0.
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const left = position === line.from ? 0 : line.number === 1 ? 16 : 4;
            return { left, right: left, top: 0, bottom: 16 };
        });

        view.dispatch({ selection: { anchor: 0 } });
        flushMeasureCycle(view);

        expect(view.dom.querySelectorAll('.cm-wrapped-line-indent')).toHaveLength(1);

        scaleXSpy.mockRestore();
        view.destroy();
    });

    it('ignores subpixel measurement jitter within epsilon', () => {
        const view = createView('- item');
        flushMeasureCycle(view);

        const dispatchSpy = vi.spyOn(view, 'dispatch');
        coordsAtPosSpy.mockImplementation((position) => {
            const left = position === 0 ? 0 : position * 8 + 0.2;
            return { left, right: left, top: 0, bottom: 16 };
        });

        view.dispatch({ selection: { anchor: 3 } });
        dispatchSpy.mockClear();
        flushMeasureCycle(view);

        expect(dispatchSpy).not.toHaveBeenCalled();
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.textIndent).toBe('-16px');

        coordsAtPosSpy.mockImplementation((position) => {
            const left = position === 0 ? 0 : position * 8 + 0.5;
            return { left, right: left, top: 0, bottom: 16 };
        });

        view.dispatch({ selection: { anchor: 4 } });
        dispatchSpy.mockClear();
        flushMeasureCycle(view);

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.textIndent).toBe('-16.5px');

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('keeps the fallback consistent with the line width retained within epsilon', () => {
        const view = createView('- first\n- second\nplain text');
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const left = position === line.from ? 0 : 16;
            return { left, right: left, top: 0, bottom: 16 };
        });
        flushMeasureCycle(view);

        // The first line changes beyond epsilon; the second jitters within it and keeps 16px.
        coordsAtPosSpy.mockImplementation((position) => {
            const line = view.state.doc.lineAt(position);
            const left = position === line.from ? 0 : line.number === 1 ? 16.5 : 16.2;
            return { left, right: left, top: 0, bottom: 16 };
        });
        view.dispatch({ selection: { anchor: 3 } });
        flushMeasureCycle(view);

        // Keep the new line unmeasured so it shows the fallback, last set by the second line.
        coordsAtPosSpy.mockReturnValue(null);
        view.dispatch({ changes: { from: view.state.doc.line(3).from, insert: '- ' } });

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.textIndent)
        ).toEqual(['-16.5px', '-16px', '-16px']);

        view.destroy();
    });

    it('does not refresh when lines with a shared fallback prefix keep their exact widths', () => {
        const view = createView('> - active item\n> - hidden item');
        const firstLine = view.state.doc.line(1);
        const secondLine = view.state.doc.line(2);

        coordsAtPosSpy.mockImplementation((position) => {
            if (position <= firstLine.to) {
                const left = (position - firstLine.from) * 8;
                return { left, right: left, top: 0, bottom: 16 };
            }

            const left = (position - secondLine.from) * 4;
            return { left, right: left, top: 16, bottom: 32 };
        });

        flushMeasureCycle(view);

        const dispatchSpy = vi.spyOn(view, 'dispatch');
        view.dispatch({ selection: { anchor: firstLine.to } });
        dispatchSpy.mockClear();
        flushMeasureCycle(view);

        expect(dispatchSpy).not.toHaveBeenCalled();

        dispatchSpy.mockRestore();
        view.destroy();
    });

    it('measures base padding per line class when themed blockquotes share a document with lists', () => {
        styleElement.textContent =
            '.cm-editor .cm-line { padding-left: 10px !important; } .cm-editor .cm-line.cm-blockQuote { padding-left: 4px !important; }';

        const blockQuoteDecorations = EditorView.decorations.of((view) => {
            const quoteLine = view.state.doc.line(2);
            return Decoration.set([Decoration.line({ attributes: { class: 'cm-blockQuote' } }).range(quoteLine.from)]);
        });
        const view = createView('- list item\n> quoted item', [blockQuoteDecorations]);

        flushMeasureCycle(view);

        const lineElements = [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')];
        expect(lineElements.map((lineElement) => lineElement.style.paddingLeft)).toEqual(['26px', '20px']);
        expect(lineElements.map((lineElement) => lineElement.style.textIndent)).toEqual(['-16px', '-16px']);

        view.destroy();
    });

    it('updates base padding when all visible lines are decorated and line padding changes', () => {
        const view = createView('- first item\n- second item');
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['26px', '26px']);

        styleElement.textContent = '.cm-editor .cm-line { padding-left: 6px !important; }';
        view.dispatch({ effects: StateEffect.appendConfig.of([]) });
        flushMeasureCycle(view);

        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['22px', '22px']);

        view.destroy();
    });

    it('reuses cached base padding on selection updates instead of rereading line styles', () => {
        const view = createView('- first item\n- second item');
        flushMeasureCycle(view);

        const styleObserver = new MutationObserver(() => {});
        styleObserver.observe(view.contentDOM, { attributeFilter: ['style'], subtree: true });
        view.dispatch({ selection: { anchor: 4 } });
        flushMeasureCycle(view);

        expect(styleObserver.takeRecords()).toEqual([]);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['26px', '26px']);

        styleObserver.disconnect();
        view.destroy();
    });

    it('reuses cached base padding on document edits instead of rereading line styles', () => {
        const view = createView('- first item\n- second item');
        view.dispatch({ selection: { anchor: 4 } });
        flushMeasureCycle(view);

        const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
        view.dispatch({ changes: { from: 4, insert: 'x' } });
        flushMeasureCycle(view);

        const lineStyleReads = getComputedStyleSpy.mock.calls.filter(([element]) =>
            element.classList.contains('cm-line')
        );
        expect(lineStyleReads).toEqual([]);
        expect(
            [...view.dom.querySelectorAll<HTMLElement>('.cm-wrapped-line-indent')].map((line) => line.style.paddingLeft)
        ).toEqual(['26px', '26px']);

        getComputedStyleSpy.mockRestore();
        view.destroy();
    });

    it('reads all prefix coordinates before toggling inline padding styles on a cache miss', () => {
        const view = createView('- first item\n> quoted item');
        flushMeasureCycle(view);

        const styleObserver = new MutationObserver(() => {});
        styleObserver.observe(view.contentDOM, { attributeFilter: ['style'], subtree: true });

        const styleMutationCountsDuringCoordsReads: number[] = [];
        coordsAtPosSpy.mockImplementation((position) => {
            styleMutationCountsDuringCoordsReads.push(styleObserver.takeRecords().length);
            const left = position * 8;
            return { left, right: left, top: 0, bottom: 16 };
        });

        view.dispatch({ effects: StateEffect.appendConfig.of([]) });
        flushMeasureCycle(view);

        expect(styleMutationCountsDuringCoordsReads.length).toBeGreaterThanOrEqual(4);
        expect(styleMutationCountsDuringCoordsReads.every((count) => count === 0)).toBe(true);
        expect(styleObserver.takeRecords().length).toBeGreaterThan(0);

        styleObserver.disconnect();
        view.destroy();
    });

    it('reads base padding from an undecorated line with the same classes instead of toggling inline styles', () => {
        styleElement.textContent =
            '.cm-editor .cm-line { padding-left: 10px !important; } .cm-editor .cm-line.cm-blockQuote { padding-left: 4px !important; }';

        const blockQuoteDecorations = EditorView.decorations.of((view) => {
            const secondLine = view.state.doc.line(2);
            const thirdLine = view.state.doc.line(3);
            return Decoration.set([
                Decoration.line({ attributes: { class: 'cm-blockQuote' } }).range(secondLine.from),
                Decoration.line({ attributes: { class: 'cm-blockQuote' } }).range(thirdLine.from),
            ]);
        });
        const view = createView('plain line\n> quoted item\nundecorated quote line', [blockQuoteDecorations]);
        flushMeasureCycle(view);

        const decoratedLine = view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent');
        const undecoratedLine = view.dom.querySelector<HTMLElement>(
            '.cm-line.cm-blockQuote:not(.cm-wrapped-line-indent)'
        );
        expect(decoratedLine?.style.paddingLeft).toBe('20px');
        expect(undecoratedLine).not.toBeNull();

        const styleObserver = new MutationObserver(() => {});
        styleObserver.observe(view.contentDOM, { attributeFilter: ['style'], subtree: true });
        const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');

        view.dispatch({ effects: StateEffect.appendConfig.of([]) });
        flushMeasureCycle(view);

        expect(styleObserver.takeRecords()).toEqual([]);
        const computedLineElements = getComputedStyleSpy.mock.calls
            .map(([element]) => element)
            .filter((element) => element.classList.contains('cm-line'));
        expect(computedLineElements).toContain(undecoratedLine);
        expect(computedLineElements).not.toContain(decoratedLine);

        styleElement.textContent =
            '.cm-editor .cm-line { padding-left: 10px !important; } .cm-editor .cm-line.cm-blockQuote { padding-left: 12px !important; }';
        view.dispatch({ effects: StateEffect.appendConfig.of([]) });
        flushMeasureCycle(view);

        expect(view.dom.querySelector<HTMLElement>('.cm-wrapped-line-indent')?.style.paddingLeft).toBe('28px');

        getComputedStyleSpy.mockRestore();
        styleObserver.disconnect();
        view.destroy();
    });

    it('skips rebuilding decorations on pure selection updates when measurements do not change', () => {
        const view = createView('- item with wrapped content');
        flushMeasureCycle(view);

        const plugin = view.plugin(wrappedLineIndentExtension) as unknown as {
            buildDecorations(): unknown;
        };
        const buildDecorationsSpy = vi.spyOn(plugin, 'buildDecorations');

        view.dispatch({ selection: { anchor: 4 } });
        flushMeasureCycle(view);

        expect(buildDecorationsSpy).not.toHaveBeenCalled();

        buildDecorationsSpy.mockRestore();
        view.destroy();
    });

    it('rebuilds decorations when a folded range intersects or uncovers a prefix', () => {
        const view = createView('- item with wrapped content', [codeFolding()]);
        flushMeasureCycle(view);

        expect(view.dom.querySelector('.cm-wrapped-line-indent')).not.toBeNull();

        view.dispatch({ effects: foldEffect.of({ from: 0, to: 4 }) });
        expect(view.dom.querySelector('.cm-wrapped-line-indent')).toBeNull();

        view.dispatch({ effects: unfoldEffect.of({ from: 0, to: 4 }) });
        expect(view.dom.querySelector('.cm-wrapped-line-indent')).not.toBeNull();

        view.destroy();
    });
});

describe('isFullDocumentReplace', () => {
    it('detects a single change replacing the whole previous document', () => {
        const transaction = createTransaction('old note', {
            from: 0,
            to: 'old note'.length,
            insert: 'new note',
        });

        expect(isFullDocumentReplace(transaction)).toBe(true);
    });

    it('ignores partial edits', () => {
        const transaction = createTransaction('old note', {
            from: 'old'.length,
            insert: 'er',
        });

        expect(isFullDocumentReplace(transaction)).toBe(false);
    });

    it('ignores multiple changes even when they cover the document overall', () => {
        const transaction = createTransaction('old note', [
            { from: 0, to: 3, insert: 'new' },
            { from: 4, to: 8, insert: 'text' },
        ]);

        expect(isFullDocumentReplace(transaction)).toBe(false);
    });

    it('ignores transactions without document changes', () => {
        const transaction = createTransaction('old note');

        expect(isFullDocumentReplace(transaction)).toBe(false);
    });
});

describe('findIndentPrefix', () => {
    it('captures quoted list prefixes', () => {
        expect(prefixTexts('> - quoted item')).toEqual(['> - ']);
        expect(prefixTexts('> > 12. nested quoted item')).toEqual(['> > 12. ']);
        expect(prefixTexts('> * [x] quoted task')).toEqual(['> * [x] ']);
    });

    it('captures quote, list, task, and indentation prefixes', () => {
        expect(prefixTexts('> quoted text')).toEqual(['> ']);
        expect(prefixTexts('> > nested quoted text')).toEqual(['> > ']);
        expect(prefixTexts('- [ ] task item')).toEqual(['- [ ] ']);
        expect(prefixTexts('- item\n  - [x] nested task')).toEqual(['- ', '  - [x] ']);
        expect(prefixTexts('   indented paragraph')).toEqual(['   ']);
    });

    it('ignores marker-like text that the parser does not treat as a marker', () => {
        expect(prefixTexts('- - -')).toEqual([null]);
        expect(prefixTexts('-not a list item')).toEqual([null]);
    });

    it('returns null when a line has no indent prefix', () => {
        expect(prefixTexts('plain paragraph')).toEqual([null]);
    });

    it('returns null for lines the parser has not reached', () => {
        const state = EditorState.create({
            doc: `${'plain paragraph\n\n'.repeat(2000)}- item`,
            extensions: [markdown({ base: markdownLanguage })],
        });

        expect(syntaxTreeAvailable(state)).toBe(false);
        expect(findIndentPrefix(state, state.doc.line(state.doc.lines))).toBeNull();
    });

    it('returns null without a Markdown parser', () => {
        const state = EditorState.create({ doc: '- item' });

        expect(findIndentPrefix(state, state.doc.line(1))).toBeNull();
    });
});

describe('getTabReplacementWidth', () => {
    it('expands tabs to the next editor tab stop', () => {
        expect(getTabReplacementWidth('', 4, 10)).toBe(40);
        expect(getTabReplacementWidth('  ', 4, 10)).toBe(20);
        expect(getTabReplacementWidth('\t', 4, 10)).toBe(40);
        expect(getTabReplacementWidth('\t- ', 4, 10)).toBe(20);
    });
});

describe('getLineDecorationStyle', () => {
    it('preserves the editor line padding when adding wrapped indent padding', () => {
        expect(getLineDecorationStyle(24, 10)).toBe('padding-left: 34px; text-indent: -24px;');
    });
});
