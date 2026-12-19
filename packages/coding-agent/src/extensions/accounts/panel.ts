import { stripVTControlCharacters } from "node:util";
import {
	type Component,
	type Focusable,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Keybinding, KeybindingsManager } from "../../core/keybindings.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { BrokerQuotaWindow, BrokerUsage } from "./client.ts";
import type { SessionAccountCosts } from "./costs.ts";

export interface AccountPanelEntry {
	id: string;
	name: string;
	tabLabel: string;
	state: string;
	account: boolean;
	pool: boolean;
	readOnly?: boolean;
	disabled: boolean;
	costs: SessionAccountCosts;
}

type BulkOperation = "enable" | "disable" | "remove";

export type AccountPanelResult =
	| { action: "use" | "manage" | "model" | "remove" | "add" | "restart" | "cancel"; selectedId: string }
	| { action: "bulk"; operation: BulkOperation; selectedIds: string[]; selectedId: string; restoreMarks?: string[] };

interface AccountPanelOptions {
	entries: readonly AccountPanelEntry[];
	currentId?: string;
	defaultId?: string;
	selectedId?: string;
	markedIds?: readonly string[];
	usage: (providerId: string, signal: AbortSignal) => Promise<BrokerUsage>;
}

type ToolbarAction = "pin" | "add" | "selectAll" | "clear" | "group" | "restart" | BulkOperation;
type Action =
	| ToolbarAction
	| "tab"
	| "toggle"
	| "next"
	| "previous"
	| "toolbar"
	| "focus"
	| "mark"
	| "refresh"
	| "model"
	| "manage"
	| "cancel"
	| "pageUp"
	| "pageDown";
type Button = { text: string; action: Action; index?: number; disabled?: boolean };
type Hit = { row: number; start: number; end: number; button: Button };

const QUOTA_BAR_WIDTH = 50;
const DETAIL_LABEL_WIDTH = 20;

export class AccountsPanel implements Component, Focusable {
	focused = true;
	readonly capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (result: AccountPanelResult) => void;
	private readonly options: AccountPanelOptions;
	private readonly accounts: AccountPanelEntry[];
	private readonly pools: AccountPanelEntry[];
	private readonly mutableEntries: ReadonlyMap<string, AccountPanelEntry>;
	private readonly markedIds: Set<string>;
	private tabs: AccountPanelEntry[];
	private selectedIndex: number;
	private toolbarFocused = false;
	private toolbarIndex = 0;
	private readonly hits: Hit[] = [];
	private hovered: Hit | undefined;
	private renderedSelection: AccountPanelEntry | undefined;
	private tabRow = 0;
	private detailOffset = 0;
	private detailPageSize = 1;
	private detailMaxOffset = 0;
	private usage: BrokerUsage | undefined;
	private request: AbortController | undefined;
	private closed = false;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		done: (result: AccountPanelResult) => void,
		options: AccountPanelOptions,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.options = options;
		this.accounts = options.entries.filter((entry) => !entry.pool);
		this.pools = options.entries.filter((entry) => entry.pool);
		this.mutableEntries = new Map(
			this.accounts.filter((entry) => entry.account && !entry.readOnly).map((entry) => [entry.id, entry]),
		);
		this.markedIds = new Set(options.markedIds?.filter((id) => this.mutableEntries.has(id)));
		const selected =
			options.entries.find((entry) => entry.id === options.selectedId) ??
			options.entries.find((entry) => entry.id === options.currentId);
		this.tabs = selected?.pool || !this.accounts.length ? this.pools : this.accounts;
		this.selectedIndex = selected ? this.tabs.indexOf(selected) : 0;
		this.loadUsage();
	}

	private get selected(): AccountPanelEntry | undefined {
		return this.tabs[this.selectedIndex];
	}

	render(width: number): string[] {
		const height = Math.max(1, this.tui.terminal.rows);
		const margin = width >= 50 ? "  " : "";
		const inner = Math.max(1, width - margin.length * 2);
		const lines = Array<string>(height).fill("");
		this.hits.length = 0;
		this.renderedSelection = this.selected;
		this.tabRow = height >= 12 ? 1 : 0;
		const title = this.selected?.pool ? "Pools" : "Accounts";
		const prefix = margin + (inner >= 60 || !this.tabs.length ? `${this.theme.bold(title)}  ` : "");
		const tabWidth = Math.max(1, width - visibleWidth(prefix) - margin.length);
		lines[this.tabRow] =
			prefix +
			this.strip(this.tabButtons(tabWidth), this.selectedIndex, this.tabRow, visibleWidth(prefix), tabWidth, "tab");
		const start = this.tabRow + (height >= 10 ? 2 : 1);
		const controls = this.controls(inner);
		const footer = controls.slice(0, Math.min(3, Math.floor(height / 5)));
		const toolbarRow = height - footer.length - 1;
		if (toolbarRow > this.tabRow) {
			const actions = this.toolbar().map((button) => [button]);
			lines[toolbarRow] = margin + this.strip(actions, this.toolbarIndex, toolbarRow, margin.length, inner, "focus");
		}
		for (const [offset, buttons] of footer.entries()) {
			const row = toolbarRow + 1 + offset;
			lines[row] = margin + this.buttons(buttons, row, margin.length, this.theme.fg("dim", " · "));
		}
		const details = this.details(inner).flatMap((line) => wrapTextWithAnsi(line, inner));
		this.detailPageSize = Math.max(0, toolbarRow - start - Number(height >= 12));
		this.detailMaxOffset = Math.max(0, details.length - this.detailPageSize);
		this.scrollDetails(0);
		const page = details.slice(this.detailOffset, this.detailOffset + this.detailPageSize);
		for (const [offset, line] of page.entries()) lines[start + offset] = margin + line;
		if (height >= 12) {
			const range = this.detailMaxOffset
				? `${this.detailOffset + 1}–${this.detailOffset + page.length}/${details.length}`
				: "";
			const marked = this.markedIds.size ? `${this.markedIds.size} selected` : "";
			lines[toolbarRow - 1] = margin + this.theme.fg("muted", [marked, range].filter(Boolean).join(" · "));
		}
		return lines.map((line) => truncateToWidth(line, width, "…"));
	}

	handleInput(data: string): void {
		if (this.closed) return;
		const matches = (key: Keybinding) => this.keybindings.matches(data, key);
		this.hovered = undefined;
		if (matches("tui.select.cancel")) this.run("cancel");
		else if (matches("app.accounts.next")) this.run("next");
		else if (matches("app.accounts.previous")) this.run("previous");
		else if (matches("app.accounts.toolbar")) this.run("toolbar");
		else if (matches("tui.select.confirm") && this.toolbarFocused) this.run(this.toolbar()[this.toolbarIndex].action);
		else if (matches("tui.select.up") || matches("tui.editor.cursorLeft")) this.move(-1);
		else if (matches("tui.select.down") || matches("tui.editor.cursorRight")) this.move(1);
		else if (matches("tui.select.pageUp")) this.run("pageUp");
		else if (matches("tui.select.pageDown")) this.run("pageDown");
		else if (matches("app.accounts.toggle")) this.run("toggle");
		else if (!this.toolbarFocused && matches("app.accounts.mark")) this.run("mark");
		else if (matches("app.accounts.add")) this.run("add");
		else if (matches("app.accounts.remove")) this.run("remove");
		else if (matches("app.accounts.model")) this.run("model");
		else if (matches("app.accounts.manage")) this.run("manage");
		else if (matches("app.accounts.refresh")) this.run("refresh");
		else return;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) return undefined;
		const hit = this.hits.find(({ row, start, end }) => row === event.y && event.x >= start && event.x < end);
		if (event.type === "move" || event.type === "leave") {
			const next = event.type === "move" ? hit : undefined;
			const changed = next?.row !== this.hovered?.row || next?.start !== this.hovered?.start;
			this.hovered = next;
			return { handled: true, render: changed };
		}
		if (event.type === "wheel" && event.wheelDelta) {
			if (event.y === this.tabRow) this.select(this.selectedIndex + Math.sign(event.wheelDelta));
			else this.scrollDetails(event.wheelDelta);
			return { handled: true };
		}
		if (!hit || event.button !== "left") return undefined;
		if (event.type === "press") return { handled: true, render: false };
		if (event.type !== "click") return undefined;
		if (!hit.button.disabled && this.selected === this.renderedSelection)
			this.run(hit.button.action, hit.button.index);
		return { handled: true };
	}

	invalidate(): void {}

	dispose(): void {
		this.closed = true;
		this.request?.abort();
	}

	private tabButtons(width: number): Button[][] {
		return this.tabs.map((entry, index) => {
			const group: Button[] = [];
			const available = Math.max(1, width - 4);
			const checkbox = entry.pool ? "" : entry.disabled ? " □" : " ■";
			const showBox = checkbox && available > visibleWidth(checkbox);
			if (showBox) {
				group.push({ action: "toggle", index, disabled: !this.mutableEntries.has(entry.id), text: checkbox });
			}
			const room = available - (showBox ? visibleWidth(checkbox) : 0);
			const status =
				(this.markedIds.has(entry.id) ? " · marked" : "") +
				(entry.id === this.options.currentId ? " ●" : "") +
				(entry.id === this.options.defaultId ? " ◆" : "");
			const badge = room >= status.length + 5 ? status : "";
			const label = truncateToWidth(
				stripVTControlCharacters(entry.tabLabel),
				Math.max(1, Math.min(38, room - badge.length - 2)),
				"…",
			);
			group.push({ action: "tab", index, text: room < 3 ? label : ` ${label}${badge} ` });
			return group;
		});
	}

	private strip(
		groups: Button[][],
		selected: number,
		row: number,
		start: number,
		width: number,
		action: "tab" | "focus",
	): string {
		const sizes = groups.map((group) => group.reduce((sum, button) => sum + visibleWidth(button.text), 0));
		const gap = action === "tab" ? "  " : " ";
		const fits = sizes.reduce((sum, size) => sum + size + gap.length, -gap.length) <= width;
		const inset = !fits && width >= 6 ? 2 : 0;
		const room = width - 2 * inset;
		let first = 0;
		let end = 0;
		let used = 0;
		while (end < groups.length) {
			if (end > first && used + gap.length + sizes[end] > room) {
				if (end > selected) break;
				first = end;
				used = 0;
			}
			used += (end > first ? gap.length : 0) + sizes[end];
			end++;
		}
		let line = "";
		if (inset) line = first ? this.buttons([{ text: "‹ ", action, index: first - 1 }], row, start, "") : "  ";
		for (let index = first; index < end; index++) {
			if (index > first) line += gap;
			const buttons = groups[index].map((button) => ({ ...button, text: truncateToWidth(button.text, room, "…") }));
			let text = this.buttons(buttons, row, start + visibleWidth(line), "");
			if (action === "tab") {
				if (index === selected) text = `\x1b[7m${this.theme.bold(this.theme.fg("accent", text))}\x1b[27m`;
				else if (this.tabs[index].disabled) text = this.theme.fg("dim", text);
			}
			line += text;
		}
		if (inset && end < groups.length) {
			line = truncateToWidth(line, width - inset, "…", true);
			line += this.buttons([{ text: " ›", action, index: end }], row, start + width - inset, "");
		}
		return line;
	}

	private buttons(buttons: Button[], row: number, start: number, gap: string): string {
		let position = start;
		return buttons
			.map((button) => {
				const end = position + visibleWidth(button.text);
				this.hits.push({ row, start: position, end, button });
				const hovered =
					this.hovered?.row === row &&
					(row === this.tabRow ? this.hovered.button.index === button.index : this.hovered.start === position);
				position = end + visibleWidth(gap);
				return hovered ? `\x1b[4m${button.text}\x1b[24m` : button.text;
			})
			.join(gap);
	}

	private toolbar(): Button[] {
		const actions: [ToolbarAction, string][] = [
			["pin", "Pin"],
			["selectAll", "Select all"],
			["clear", "Clear"],
			["enable", "Enable"],
			["disable", "Disable"],
			["remove", "Delete"],
			["add", "+ Add"],
		];
		if (this.accounts.length && this.pools.length)
			actions.push(["group", this.selected?.pool ? "Accounts" : "Pools"]);
		actions.push(["restart", "Restart broker"]);
		return actions.map(([action, label], index) => {
			const disabled = !this.enabled(action);
			const text = this.theme.fg(disabled ? "dim" : "accent", `[${label}]`);
			return {
				action,
				disabled,
				text: this.toolbarFocused && index === this.toolbarIndex ? `\x1b[7m${text}\x1b[27m` : text,
			};
		});
	}

	private controls(width: number): Button[][] {
		const lines: Button[][] = [];
		let used = 0;
		const add = (key: Keybinding, label: string, action: Action) => {
			const shortcut = this.keybindings.getKeys(key)[0];
			const text = truncateToWidth(shortcut ? `${shortcut} ${label}` : label, width, "…");
			const size = visibleWidth(text);
			if (!lines.length || used + 3 + size > width) {
				lines.push([]);
				used = 0;
			}
			lines.at(-1)!.push({ action, text: this.theme.fg("muted", text) });
			used += size + (used ? 3 : 0);
		};
		add("app.accounts.next", "next", "next");
		add("app.accounts.previous", "previous", "previous");
		add("tui.select.cancel", "close", "cancel");
		add("app.accounts.toolbar", this.toolbarFocused ? "tabs" : "actions", "toolbar");
		if (this.toolbarFocused) add("tui.select.confirm", "run action", this.toolbar()[this.toolbarIndex].action);
		if (this.selected && this.mutableEntries.has(this.selected.id)) {
			add("app.accounts.toggle", this.selected.disabled ? "enable" : "disable", "toggle");
			if (!this.toolbarFocused)
				add("app.accounts.mark", this.markedIds.has(this.selected.id) ? "unmark" : "mark for bulk", "mark");
		}
		if (this.selected && !this.selected.disabled) add("app.accounts.model", "model", "model");
		if (this.selected?.account) {
			add("app.accounts.manage", "manage", "manage");
			add("app.accounts.refresh", "refresh", "refresh");
		}
		add("tui.select.pageUp", "scroll up", "pageUp");
		add("tui.select.pageDown", "scroll down", "pageDown");
		return lines;
	}

	private enabled(action: ToolbarAction): boolean {
		if (action === "pin") return this.pinTarget() !== undefined;
		if (action === "add" || action === "restart" || action === "group") return true;
		if (action === "selectAll") return this.markedIds.size < this.mutableEntries.size;
		if (action === "clear") return this.markedIds.size > 0;
		const ids = this.markedIds.size ? this.markedIds : [this.selected?.id ?? ""];
		for (const id of ids) {
			const entry = this.mutableEntries.get(id);
			if (entry && (action === "remove" || entry.disabled === (action === "enable"))) return true;
		}
		return false;
	}

	private pinTarget(): AccountPanelEntry | undefined {
		if (this.markedIds.size > 1) return undefined;
		const [id] = this.markedIds;
		const entry = id === undefined ? this.selected : this.mutableEntries.get(id);
		return entry?.disabled ? undefined : entry;
	}

	private run(action: Action, index = this.selectedIndex): void {
		const selectedId = this.selected?.id ?? "";
		switch (action) {
			case "tab":
				this.select(index);
				break;
			case "next":
				this.select(this.selectedIndex + 1);
				break;
			case "previous":
				this.select(this.selectedIndex - 1);
				break;
			case "pageUp":
				this.scrollDetails(-this.detailPageSize);
				break;
			case "pageDown":
				this.scrollDetails(this.detailPageSize);
				break;
			case "toolbar":
				this.toolbarFocused = !this.toolbarFocused;
				break;
			case "focus":
				this.toolbarFocused = true;
				this.toolbarIndex = index;
				break;
			case "group": {
				this.tabs = this.selected?.pool ? this.accounts : this.pools;
				this.toolbarFocused = false;
				this.selectedIndex = Math.max(
					0,
					this.tabs.findIndex((entry) => entry.id === this.options.currentId),
				);
				this.loadUsage();
				break;
			}
			case "toggle": {
				const entry = this.tabs[index];
				if (!entry || !this.mutableEntries.has(entry.id)) return;
				this.finish({
					action: "bulk",
					operation: entry.disabled ? "enable" : "disable",
					selectedIds: [entry.id],
					selectedId,
					restoreMarks: [...this.markedIds],
				});
				break;
			}
			case "mark":
				if (this.mutableEntries.has(selectedId) && !this.markedIds.delete(selectedId))
					this.markedIds.add(selectedId);
				break;
			case "selectAll":
				for (const id of this.mutableEntries.keys()) this.markedIds.add(id);
				break;
			case "clear":
				this.markedIds.clear();
				break;
			case "pin": {
				const target = this.pinTarget();
				if (target) this.finish({ action: "use", selectedId: target.id });
				break;
			}
			case "enable":
			case "disable":
			case "remove":
				if (!this.enabled(action)) return;
				if (action === "remove" && !this.markedIds.size) this.finish({ action, selectedId });
				else
					this.finish({
						action: "bulk",
						operation: action,
						selectedIds: this.markedIds.size ? [...this.markedIds] : [selectedId],
						selectedId,
					});
				break;
			case "refresh":
				if (this.selected?.account) this.loadUsage();
				break;
			case "model":
				if (this.selected && !this.selected.disabled) this.finish({ action, selectedId });
				break;
			case "manage":
				if (this.selected?.account) this.finish({ action, selectedId });
				break;
			case "add":
			case "restart":
			case "cancel":
				this.finish({ action, selectedId });
				break;
		}
	}

	private move(delta: number): void {
		if (!this.toolbarFocused) this.select(this.selectedIndex + delta);
		else {
			const count = this.toolbar().length;
			this.toolbarIndex = (this.toolbarIndex + delta + count) % count;
		}
	}

	private select(index: number): void {
		this.toolbarFocused = false;
		if (!this.tabs.length) return;
		const next = (index + this.tabs.length) % this.tabs.length;
		if (next === this.selectedIndex) return;
		this.selectedIndex = next;
		this.loadUsage();
	}

	private scrollDetails(delta: number): void {
		this.detailOffset = Math.max(0, Math.min(this.detailMaxOffset, this.detailOffset + delta));
	}

	private finish(result: AccountPanelResult): void {
		this.dispose();
		this.done(result);
	}

	private loadUsage(): void {
		this.request?.abort();
		this.detailOffset = 0;
		this.usage = undefined;
		const entry = this.selected;
		if (!entry?.account) return;
		const request = new AbortController();
		this.request = request;
		void this.options.usage(entry.id, request.signal).then(
			(usage) => {
				if (request.signal.aborted || this.closed) return;
				this.usage = usage;
				this.tui.requestRender();
			},
			() => {
				if (request.signal.aborted || this.closed) return;
				this.usage = { status: "unavailable", reason: "Could not load provider usage.", windows: [], credits: [] };
				this.tui.requestRender();
			},
		);
	}

	private details(width: number): string[] {
		const entry = this.selected;
		if (!entry) return ["No accounts yet. Choose + Add to connect an account."];
		const theme = this.theme;
		const lines = [
			theme.bold(stripVTControlCharacters(entry.name)),
			theme.fg("muted", `${entry.pool ? "Pool" : "Account"} · ${entry.state}`),
		];
		const status = [
			entry.id === this.options.currentId ? "● In use in this session" : "",
			entry.id === this.options.defaultId ? "◆ Default for new sessions" : "",
		].filter(Boolean);
		if (status.length) lines.push(theme.fg("accent", status.join(" · ")));
		lines.push(theme.fg("dim", `ID: ${entry.id}`));
		if (entry.readOnly)
			lines.push(theme.fg("muted", "Managed in config.yaml. Edit the file and restart the broker to make changes."));
		if (entry.pool) {
			lines.push("", theme.fg("muted", "Pools route across accounts. Choose Accounts to see individual usage."));
		} else if (!entry.account) {
			lines.push("", theme.fg("muted", "Usage and management are unavailable for this cached account."));
		} else if (!this.usage) lines.push("", theme.fg("muted", "Loading provider subscription usage…"));
		else if (this.usage.status !== "available")
			lines.push("", theme.fg(this.usage.status === "unsupported" ? "muted" : "warning", this.usage.reason));
		else {
			if (!this.usage.windows.length) lines.push("", theme.fg("muted", "Subscription quota windows not reported."));
			for (const window of this.usage.windows) lines.push("", ...this.quotaLines(window, width));
			if (this.usage.credits.length) lines.push("", theme.bold("Credits"));
			for (const credit of this.usage.credits) {
				const amount = credit.unlimited
					? "unlimited"
					: `${credit.amount?.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${credit.unit}`;
				lines.push(`${theme.fg("muted", credit.label.padEnd(DETAIL_LABEL_WIDTH))}${amount}`);
			}
		}
		lines.push(
			"",
			theme.bold("This session"),
			theme.fg("dim", "API-rate estimates in USD, not subscription charges or quota."),
		);
		if (!entry.pool)
			lines.push(...this.costLines(entry.costs.account, entry.costs.accountResponses, "Pinned account"));
		if (entry.pool || entry.costs.poolResponses) {
			lines.push(
				...this.costLines(
					entry.costs.unattributedPools,
					entry.costs.poolResponses,
					"All pool responses · excluded from account totals",
				),
			);
		}
		return lines;
	}

	private quotaLines(window: BrokerQuotaWindow, width: number): string[] {
		const { usedPercent: percent, recentPercentPerHour } = window;
		const now = Date.now();
		const reset = window.resetAt ? Date.parse(window.resetAt) : 0;
		const durationMs = window.durationMs ?? knownWindowDuration(window.label);
		const elapsed = durationMs && reset > now ? durationMs - (reset - now) : 0;
		const label = `${Math.floor(percent)}% used`;
		const barWidth = Math.max(0, Math.min(QUOTA_BAR_WIDTH, width - label.length - 1));
		const filled = barWidth && percent > 0 ? Math.max(1, Math.round((percent / 100) * barWidth)) : 0;
		const marker = durationMs && elapsed > 0 ? Math.floor((barWidth * elapsed) / durationMs) : -1;
		const segment = (start: number, end: number) => {
			const split = Math.min(end, Math.max(start, filled));
			return (
				this.theme.fg("accent", "█".repeat(split - start)) + this.theme.fg("borderMuted", "█".repeat(end - split))
			);
		};
		const bar =
			marker >= 0 && marker < barWidth
				? `${segment(0, marker)}┃${segment(marker + 1, barWidth)}`
				: segment(0, barWidth);
		const lines = [
			this.theme.bold(window.label),
			`${barWidth ? `${bar} ` : ""}${percent >= 100 ? this.theme.fg("error", label) : label}`,
		];
		if (!window.resetAt) return [...lines, this.theme.fg("muted", "Reset time not reported")];
		if (reset <= now) return [...lines, this.theme.fg("muted", "Reset time passed · refresh usage")];
		const progress = durationMs && elapsed > 0 ? ` · ${duration(elapsed)} of ${duration(durationMs)} elapsed` : "";
		lines.push(this.theme.fg("muted", `Resets in ${duration(reset - now)} · ${localTime(reset)}${progress}`));
		if (percent >= 100) return [...lines, this.theme.fg("error", "Usage limit reached")];
		if (percent <= 0) return lines;
		const fetchedAt = window.fetchedAt ?? now;
		const observed = elapsed - (now - fetchedAt);
		if (fetchedAt > now || (!recentPercentPerHour && observed < 5 * 60_000)) return lines;
		const rate = recentPercentPerHour ?? (percent * HOUR_MS) / observed;
		const limit = fetchedAt + ((100 - percent) * HOUR_MS) / rate;
		const projected = percent + (rate * (reset - fetchedAt)) / HOUR_MS;
		const pace = `${recentPercentPerHour ? "Recent pace" : "Average pace"}: ${rate < 0.1 ? "<0.1" : rate.toFixed(1)}%/h`;
		if (limit <= now) lines.push(this.theme.fg("warning", `${pace} · Estimated limit time passed. Refresh usage.`));
		else if (limit < reset) {
			lines.push(
				this.theme.fg(
					"warning",
					`${pace} · Limit in ~${duration(limit - now)} (${localTime(limit)}) · ${duration(reset - limit)} before reset`,
				),
			);
		} else {
			lines.push(this.theme.fg("muted", `${pace} · Enough until reset (~${Math.round(projected)}% used by then)`));
		}
		return lines;
	}

	private costLines(cost: SessionAccountCosts["account"], responses: number, label: string): string[] {
		if (!responses) return ["", `${label}: ${this.theme.fg("muted", "no recorded responses")}`];
		const row = (name: string, value: number) =>
			`${this.theme.fg("muted", name.padEnd(DETAIL_LABEL_WIDTH))}$${value.toFixed(4)}`;
		return [
			"",
			`${label} ${this.theme.fg("muted", `(${responses} ${responses === 1 ? "response" : "responses"})`)}`,
			row("Input", cost.input),
			row("Output", cost.output),
			row("Cache read", cost.cacheRead),
			row("Cache write", cost.cacheWrite),
			this.theme.bold(`${"Total".padEnd(DETAIL_LABEL_WIDTH)}$${cost.total.toFixed(4)}`),
			this.theme.fg("dim", "Recorded rates; missing catalog prices are not billing data."),
		];
	}
}

const HOUR_MS = 3_600_000;

function knownWindowDuration(label: string): number | undefined {
	if (/^(?:(?:Claude|Codex|ChatGPT) )?5(?:[ -]*hours?|h)\b/i.test(label)) return 5 * HOUR_MS;
	if (/^(?:(?:Claude|Codex|ChatGPT) )?(?:7(?:[ -]*days?|d)|weekly)\b/i.test(label)) return 7 * 24 * HOUR_MS;
	return undefined;
}

function duration(milliseconds: number): string {
	const minutes = Math.ceil(milliseconds / 60_000);
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
	if (hours) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
	return `${minutes}m`;
}

function localTime(timestamp: number): string {
	return new Date(timestamp).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}
