import {
	decodePrintableKey,
	Editor,
	type EditorOptions,
	type EditorTheme,
	isKeyRelease,
	isKeyRepeat,
	parseKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type DictationTarget, defaultDictationTarget } from "../../../core/dictation-target.ts";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.ts";
import { theme } from "../theme/theme.ts";
import { Dictation, type DictationResult } from "./dictation.ts";
import { formatKeyText } from "./keybinding-hints.ts";
import type { StatusIndicator } from "./status-indicator.ts";

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
};

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private workingStatusIndicator: StatusIndicator | undefined;
	private borderBadge: string | undefined;
	private mainBorderBadge: ((width: number) => string) | undefined;
	public readonly embedWorkingStatus: boolean;
	public onSpaceHold?: (end: AbortSignal) => void;
	public readonly wantsKeyRelease = true;
	private dictation?: Dictation;
	private dictationHold?: AbortSignal;
	private spacePress?: { timer: NodeJS.Timeout; hold?: AbortController };
	public actionHandlers: Map<AppKeybinding, () => unknown> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		super(tui, theme, options);
		this.keybindings = keybindings;
		this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	/** Show a styled badge at the right end of the top border, or remove it with undefined. */
	setBorderBadge(badge: string | undefined): void {
		this.borderBadge = badge;
	}

	/** Set the main-session badge, which is hidden while the editor addresses an extension view. */
	setMainBorderBadge(render: ((width: number) => string) | undefined): void {
		this.mainBorderBadge = render;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const badge = this.renderBorderBadge(width);
		return this.renderStatusBorder(width - visibleWidth(badge), hiddenLineCount) + badge;
	}

	private renderBorderBadge(width: number): string {
		if (this.dictation) {
			const key = this.keybindings.getKeys("tui.select.cancel")[0];
			const cancel = key ? `(${key === "escape" ? "esc" : formatKeyText(key)} to cancel)` : "";
			const badge = [this.dictation.languageBadge, cancel].filter(Boolean).join(" ");
			return truncateToWidth(theme.fg("muted", visibleWidth(badge) <= width ? badge : cancel), width);
		}
		if (width < 12) return "";
		const half = Math.floor(width / 2);
		if (this.borderBadge) return truncateToWidth(this.borderBadge, half);
		if (this.embedWorkingStatus && this.workingStatusIndicator?.takesWholeBorder()) return "";
		// Leave room for the working indicator, but let wider screens show several quota windows.
		const available = width - Math.min(32, half);
		return truncateToWidth(this.mainBorderBadge?.(available) ?? "", available);
	}

	private renderStatusBorder(width: number, hiddenLineCount: number): string {
		const indicator = this.workingStatusIndicator;
		if (!this.embedWorkingStatus || !indicator || width <= 0) {
			return super.renderTopBorder(width, hiddenLineCount);
		}

		let status = indicator.renderInBorder(Math.max(1, width - 5));
		let statusWidth = visibleWidth(status);
		if (statusWidth === 0) return super.renderTopBorder(width, hiddenLineCount);

		const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined;
		const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
		const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
		const canFitOverflow = () =>
			overflowLabel !== undefined && overflowLabelWidth + 2 <= width && overflowStart - (3 + statusWidth + 1) >= 1;

		if (overflowLabel && !canFitOverflow()) {
			status = indicator.renderSpinnerInBorder(width);
			statusWidth = visibleWidth(status);
		}

		if (canFitOverflow()) {
			const leftBlockWidth = 3 + statusWidth + 1;
			return (
				this.borderColor("── ") +
				status +
				this.borderColor(
					` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`,
				)
			);
		}

		if (width >= statusWidth + 5) {
			return this.borderColor("── ") + status + this.borderColor(` ${"─".repeat(width - statusWidth - 4)}`);
		}

		status = indicator.renderSpinnerInBorder(width);
		statusWidth = visibleWidth(status);
		const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
		return (
			this.borderColor("─".repeat(prefixWidth)) +
			status +
			this.borderColor("─".repeat(Math.max(0, width - prefixWidth - statusWidth)))
		);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => unknown): void {
		this.actionHandlers.set(action, handler);
	}

	protected override get inputPreview() {
		return this.dictation?.preview;
	}

	startDictation(
		onDone: (result: DictationResult) => void,
		target: DictationTarget = defaultDictationTarget(),
		hold?: AbortSignal,
	): void {
		if (this.dictation) throw new Error("Dictation is already active.");
		const cursor = this.getCursor();
		this.dictation = new Dictation(
			this.getLines(),
			cursor,
			target,
			() => this.tui.requestRender(),
			(result) => {
				this.dictation = undefined;
				this.dictationHold = undefined;
				this.tui.requestRender();
				onDone(result);
			},
		);
		this.dictationHold = hold;
		this.tui.requestRender();
	}

	finishDictation(): void {
		this.dictation?.finish();
	}

	cancelDictation(): void {
		this.dictation?.cancel();
	}

	onBlur(): void {
		this.cancelSpacePress();
		this.cancelDictation();
	}

	/** Discard an unfinished tap or recording when its draft is replaced. */
	cancelSpacePress(): void {
		this.endSpacePress("discard");
	}

	private endSpacePress(reason: "release" | "discard"): void {
		const press = this.spacePress;
		if (!press) return;
		this.spacePress = undefined;
		clearInterval(press.timer);
		if (press.hold) press.hold.abort(reason);
		else if (reason === "release" && this.focused) {
			super.handleInput(" ");
			this.tui.requestRender();
		}
	}

	private beginSpacePress(): boolean {
		const start = this.onSpaceHold;
		if (!start || !this.focused) return false;
		const read = this.tui.terminal.beginSpacePress?.();
		if (!read) return false;
		// Below Windows' minimum typematic delay (250 ms), so a hold wins before hardware repeats.
		const threshold = performance.now() + 180;
		const timer = setInterval(() => {
			const press = this.spacePress;
			if (!press) return;
			const held = read();
			if (held === undefined || (!press.hold && !this.focused)) this.endSpacePress("discard");
			else if (!held) this.endSpacePress("release");
			else if (!press.hold && performance.now() >= threshold) {
				press.hold = new AbortController();
				start(press.hold.signal);
			}
		}, 12).unref();
		this.spacePress = { timer };
		return true;
	}

	handleInput(data: string): void {
		const space = (this.spacePress || this.onSpaceHold) && parseKey(data) === "space";
		if (isKeyRelease(data)) {
			if (space) this.endSpacePress("release");
			return; // The base editor would otherwise insert printable release events.
		}
		const dictation = this.dictation;
		if (dictation) {
			if (this.keybindings.matches(data, "tui.select.cancel")) {
				if (!isKeyRepeat(data)) this.cancelDictation();
				return;
			}
			if (this.keybindings.matches(data, "app.editor.dictate") || this.keybindings.matches(data, "tui.input.tab")) {
				if (!isKeyRepeat(data)) this.finishDictation();
				return;
			}
			const hold = this.spacePress?.hold;
			if (
				space ||
				!hold ||
				hold.signal !== this.dictationHold ||
				!dictation.isStarting ||
				!(
					/^[^\p{Cc}]/u.test(data) ||
					decodePrintableKey(data) !== undefined ||
					data.startsWith("\x1b[200~") ||
					this.keybindings.matches(data, "app.clipboard.pasteImage")
				)
			) {
				return;
			}
			// Keep polling until release so repeats of the discarded Space press stay suppressed.
			hold.abort("discard");
			dictation.cancel();
		}
		if (this.spacePress) {
			if (this.spacePress.hold) {
				if (space) return;
			} else {
				if (space && isKeyRepeat(data)) return;
				// Preserve order when a second tap, text, or paste arrives before the next physical-state sample.
				this.endSpacePress(this.keybindings.matches(data, "tui.select.cancel") ? "discard" : "release");
			}
		}
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// Selection page keys move an open autocomplete menu before app actions run.
		// This lets users bind Ctrl+V even though it pastes images by default.
		if (
			this.isShowingAutocomplete() &&
			(this.keybindings.matches(data, "tui.select.pageUp") || this.keybindings.matches(data, "tui.select.pageDown"))
		) {
			super.handleInput(data);
			return;
		}

		// Check for clipboard paste keybinding
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Explicit history bindings take precedence over app actions while the editor is focused.
		// This lets users bind Ctrl+P even though it cycles models by default.
		if (
			this.keybindings.matches(data, "tui.editor.historyPrevious") ||
			this.keybindings.matches(data, "tui.editor.historyNext")
		) {
			super.handleInput(data);
			return;
		}

		if (
			this.keybindings.matches(data, "app.subagents.select") &&
			this.getText().length === 0 &&
			!this.isShowingAutocomplete()
		) {
			const handler = this.actionHandlers.get("app.subagents.select");
			if (handler) {
				handler();
				return;
			}
		}

		// Check all other app actions
		for (const [action, handler] of this.actionHandlers) {
			if (
				action !== "app.interrupt" &&
				action !== "app.exit" &&
				action !== "app.subagents.select" &&
				this.keybindings.matches(data, action)
			) {
				if (action === "app.editor.dictate" && isKeyRepeat(data)) return;
				if (handler() === false && action === "app.subagents.background") continue;
				return;
			}
		}

		if (space && !isKeyRepeat(data) && this.beginSpacePress()) return;
		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
