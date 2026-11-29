import { stripVTControlCharacters } from "node:util";
import { Text, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { type SpeechInputEvent, startSpeechInput } from "../src/core/speech-input.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

vi.mock("../src/core/speech-input.ts", () => ({ startSpeechInput: vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setupEditor() {
	let held: boolean | undefined = true;
	const terminal = Object.assign(new VirtualTerminal(), { beginSpacePress: () => (held ? () => held : undefined) });
	const tui = new TuiMainScreen(terminal);
	const keys = new KeybindingsManager();
	const editor = new CustomEditor(tui, defaultEditorTheme, keys);
	tui.addChild(editor);
	tui.setFocus(editor);
	const captures: AbortSignal[] = [];
	editor.onSpaceHold = (end) => captures.push(end);
	return {
		tui,
		editor,
		keys,
		captures,
		physical: (state: boolean | undefined) => {
			held = state;
		},
	};
}

function microphone() {
	let emit: (event: SpeechInputEvent) => void;
	vi.mocked(startSpeechInput).mockImplementation((send) => {
		emit = send;
		return { dispose() {}, stop() {} };
	});
	return (event: SpeechInputEvent) => emit(event);
}

describe("hold Space to dictate", () => {
	it("keeps fast taps, following text, and pasted spaces in order without recording", () => {
		const { editor, physical, captures } = setupEditor();
		editor.handleInput(" ");
		editor.handleInput(" ");
		editor.handleInput("x");
		editor.handleInput("\x1b[200~  y\x1b[201~");
		editor.handleInput(" ");
		physical(false);
		vi.advanceTimersByTime(500);
		editor.handleInput("\x1b[32;1:3u");
		expect(editor.getText()).toBe("  x  y ");
		expect(captures).toHaveLength(0);
	});

	it("uses a physical release to finish, not a pause between repeats", () => {
		const { editor, captures, physical } = setupEditor();
		editor.handleInput(" ");
		vi.advanceTimersByTime(300);
		editor.handleInput(" ");
		editor.handleInput("\x1b[32;1:2u");
		vi.advanceTimersByTime(5000);
		expect(captures).toHaveLength(1);
		expect(captures[0].aborted).toBe(false);
		physical(false);
		vi.advanceTimersByTime(30);
		expect(captures[0].reason).toBe("release");
		expect(editor.getText()).toBe("");
	});

	it("honors a terminal release and cancels a pending press when the editor loses focus", () => {
		const { tui, editor, captures } = setupEditor();
		editor.handleInput(" ");
		tui.setFocus(new Text("dialog"));
		tui.setFocus(editor);
		vi.advanceTimersByTime(300);
		expect(captures).toHaveLength(0);
		editor.handleInput(" ");
		vi.advanceTimersByTime(300);
		editor.handleInput("\x1b[32;1:3u");
		expect(captures[0].reason).toBe("release");
		expect(editor.getText()).toBe("");
	});

	it("keeps plain spaces when the terminal cannot confirm a physical press", () => {
		const { editor, physical, captures } = setupEditor();
		physical(undefined);
		editor.handleInput(" ");
		vi.advanceTimersByTime(600);
		editor.handleInput(" ");
		expect(editor.getText()).toBe("  ");
		expect(captures).toHaveLength(0);
	});

	it("draws the live transcript and level at the insertion point; Escape restores the draft and cursor", () => {
		initTheme("dark", false);
		const { editor, physical } = setupEditor();
		const emit = microphone();
		editor.setText("fix tests", { line: 0, col: 3 });
		editor.setBorderBadge("@worker");
		editor.onSpaceHold = (hold) => {
			editor.startDictation(({ text }) => editor.insertTextAtCursor(text));
			hold.addEventListener("abort", () => editor.finishDictation(), { once: true });
		};
		editor.handleInput(" ");
		vi.advanceTimersByTime(250);
		emit({ type: "ready" });
		emit({ type: "partial", text: "old" });
		emit({ type: "partial", text: "flaky" });
		const render = () => editor.render(48).map(stripVTControlCharacters);
		expect(render()[0]).toMatch(/\(esc to cancel\)$/);
		expect(render()[1].trim()).toBe("fix flaky▁ tests");
		emit({ type: "level", level: 1 });
		expect(render()[1].trim()).toBe("fix flaky█ tests");
		emit({ type: "final", text: "flaky" });
		emit({ type: "partial", text: "integration" });
		expect(render()[1].trim()).toBe("fix flaky integration█ tests");
		expect(editor.render(9).every((line) => visibleWidth(line) === 9)).toBe(true);
		expect(editor.getText()).toBe("fix tests");
		editor.handleInput("\r");
		editor.handleInput("\x1b");
		editor.handleInput(" ");
		physical(false);
		vi.advanceTimersByTime(30);
		emit({ type: "end" });
		expect(render()[0]).toMatch(/@worker$/);
		expect(editor.getText()).toBe("fix tests");
		expect(editor.getCursor()).toEqual({ line: 0, col: 3 });
		editor.handleInput("!");
		expect(editor.getText()).toBe("fix! tests");
	});

	it("keeps only the cleaned final words as one undoable edit, and discards a later round on blur", () => {
		initTheme("dark", false);
		const { editor, tui } = setupEditor();
		const emit = microphone();
		editor.setText("fixnow", { line: 0, col: 3 });
		const keep = ({ text }: { text: string }) => editor.insertTextAtCursor(text);
		editor.startDictation(keep);
		emit({ type: "partial", text: "temporary words" });
		editor.handleInput("\t");
		emit({ type: "final", text: "umm keep like uhhh this" });
		emit({ type: "end" });
		expect(editor.getText()).toBe("fix keep like this now");
		editor.startDictation(keep);
		emit({ type: "final", text: "discard me" });
		tui.setFocus(new Text("dialog"));
		emit({ type: "end" });
		expect(editor.getText()).toBe("fix keep like this now");
		tui.setFocus(editor);
		editor.handleInput("\x1b[45;5u");
		expect(editor.getText()).toBe("fixnow");
		expect(editor.getCursor()).toEqual({ line: 0, col: 3 });
	});
});
