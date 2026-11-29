import type { SpeechInstallProgress } from "../../../core/speech-installer.ts";
import { formatSize } from "../../../core/tools/truncate.ts";
import { theme } from "../theme/theme.ts";
import { ThemedText } from "./themed-text.ts";

/** One setup operation, rendered at the independent widths of the transcript and input dock. */
export class SpeechSetupProgress {
	readonly chat: ThemedText;
	readonly dock: ThemedText;
	private message = "";
	private activityFrame = 0;
	private hint: string;
	private color: "accent" | "success" | "error" | "warning" = "accent";

	constructor(cancelHint: string, outputPad: number) {
		this.hint = `${cancelHint} · When ready, run /dictate to record.`;
		const render = () => `${theme.fg(this.color, this.message)}\n${theme.fg("dim", this.hint)}`;
		this.chat = new ThemedText(render, outputPad, 0);
		this.dock = new ThemedText(render, 1, 0);
	}

	update({ message, receivedBytes, totalBytes }: SpeechInstallProgress): void {
		let detail: string;
		if (receivedBytes !== undefined && totalBytes !== undefined && totalBytes > 0) {
			const percent = Math.min(100, Math.floor((receivedBytes / totalBytes) * 100));
			const filled = Math.floor(percent / 10);
			detail = `[${"=".repeat(filled)}${"-".repeat(10 - filled)}] ${percent}% · ${formatSize(receivedBytes)} / ${formatSize(totalBytes)}`;
		} else {
			// Bounce on real phase/transfer updates. There is nothing to schedule or cancel while idle.
			const offset = Math.abs(7 - this.activityFrame);
			this.activityFrame = (this.activityFrame + 1) % 14;
			detail = `[${"-".repeat(offset)}<=>${"-".repeat(7 - offset)}]`;
			if (receivedBytes !== undefined) detail += ` ${formatSize(receivedBytes)} received · total unknown`;
		}
		this.message = `Speech setup: ${message.replace(/(?:…|\.{3})$/u, "")} · ${detail}`;
		this.chat.invalidate();
		this.dock.invalidate();
	}

	finish(message: string, hint: string, color: "success" | "error" | "warning"): void {
		this.message = message;
		this.hint = hint;
		this.color = color;
		this.chat.invalidate();
	}
}
