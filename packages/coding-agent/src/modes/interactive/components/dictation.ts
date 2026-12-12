import type { DictationTarget } from "../../../core/dictation-target.ts";
import { translateDictationText } from "../../../core/dictation-text-translation.ts";
import { type SpeechInputEvent, startSpeechInput } from "../../../core/speech-input.ts";
import { getSpeechVocabulary } from "../../../core/speech-vocabulary.ts";
import { theme } from "../theme/theme.ts";

export interface DictationResult {
	text: string;
	error?: string;
}

const heights = "▁▂▃▄▅▆▇█";
const wordStart = /^[\p{L}\p{M}\p{N}_]/u;
const wordEnd = /[\p{L}\p{M}\p{N}_]$/u;

export class Dictation {
	private readonly input: ReturnType<typeof startSpeechInput>;
	private readonly target: DictationTarget;
	private readonly afterWord: boolean;
	private readonly beforeWord: boolean;
	private readonly vocabulary: ReturnType<typeof getSpeechVocabulary>;
	private readonly redraw: () => void;
	private readonly done: (result: DictationResult) => void;
	private state: "starting" | "listening" | "stopping" | "closed" = "starting";
	private confirmed = "";
	private translation?: AbortController;
	private partial = "";
	private height = 0;
	private readonly sourceLanguages = new Set<string>();

	constructor(
		lines: readonly string[],
		cursor: { line: number; col: number },
		target: DictationTarget,
		redraw: () => void,
		done: (result: DictationResult) => void,
	) {
		const line = lines[cursor.line];
		this.afterWord = wordEnd.test(line.slice(0, cursor.col));
		this.beforeWord = wordStart.test(line.slice(cursor.col));
		this.target = target;
		this.redraw = redraw;
		this.done = done;
		this.vocabulary = getSpeechVocabulary(lines, cursor);
		this.input = startSpeechInput(
			(event) => this.update(event),
			this.vocabulary.hotwords,
			target.kind === "original" ? "transcribe" : "translate",
		);
	}

	get isStarting(): boolean {
		return this.state === "starting";
	}

	get languageBadge(): string {
		if (this.target.kind === "language") {
			return this.translation ? `Translating to ${this.target.name}` : `English preview → ${this.target.name}`;
		}
		const sources = [...this.sourceLanguages].join(", ");
		return sources && this.target.kind === "english" ? `${sources} → English` : sources;
	}

	get preview() {
		const words = [this.confirmed, this.partial].filter(Boolean).join(" ");
		const color = this.height >= 7 ? "error" : this.height >= 5 ? "warning" : "success";
		return {
			text: this.afterWord && wordStart.test(words) ? ` ${words}` : words,
			style: (text: string) => theme.fg("muted", text),
			cursor: this.state === "listening" ? theme.fg(color, heights[this.height]) : theme.fg("dim", "…"),
		};
	}

	finish(): void {
		if (this.state === "closed" || this.state === "stopping") return;
		this.state = "stopping";
		this.input.stop();
		this.redraw();
	}

	cancel(): void {
		if (this.state === "closed") return;
		this.state = "closed";
		this.translation?.abort();
		this.input.dispose();
		this.done({ text: "" });
	}

	private update(event: SpeechInputEvent): void {
		if (this.state === "closed") return;
		switch (event.type) {
			case "ready":
				if (this.state === "starting") this.state = "listening";
				break;
			case "level": {
				const decibels = 20 * Math.log10(event.level);
				const height = Math.max(0, Math.min(7, Math.round((decibels + 55) / 7)));
				if (height === this.height) return;
				this.height = height;
				break;
			}
			case "partial":
				if (this.partial === event.text) return;
				this.partial = event.text;
				break;
			case "translation":
			case "transcription":
			case "final": {
				if (event.type !== "final" && event.language) this.sourceLanguages.add(event.language);
				const text =
					event.type !== "final"
						? event.text.trim()
						: event.text
								.split(/\s+/u)
								.filter((word) => word && !/^(?:u+h+m*|u+m+)[.,!?;:]*$/iu.test(word))
								.join(" ");
				if (text) this.confirmed += (this.confirmed ? " " : "") + text;
				this.partial = "";
				break;
			}
			case "end": {
				if (event.error) {
					this.complete(this.target.kind === "original" ? this.confirmed : "", event.error);
					return;
				}
				const words =
					this.target.kind === "original" ? this.confirmed : this.vocabulary.restoreIdentifiers(this.confirmed);
				if (this.target.kind === "language" && words) void this.translate(words, this.target);
				else this.complete(words);
				return;
			}
		}
		this.redraw();
	}

	private async translate(words: string, target: Extract<DictationTarget, { kind: "language" }>): Promise<void> {
		this.state = "stopping";
		const controller = new AbortController();
		this.translation = controller;
		this.redraw();
		let text: string;
		try {
			text = await translateDictationText(words, this.vocabulary.terms, target, controller.signal);
		} catch (error) {
			if (!controller.signal.aborted) this.complete("", error instanceof Error ? error.message : String(error));
			return;
		}
		if (!controller.signal.aborted) this.complete(text);
	}

	private complete(words: string, error?: string): void {
		this.state = "closed";
		const leading = this.afterWord && wordStart.test(words) ? " " : "";
		const trailing = this.beforeWord && /[\p{L}\p{M}\p{N}_\p{Pe}\p{Pf}.!?,;:]$/u.test(words) ? " " : "";
		this.done({ text: leading + words + trailing, error });
	}
}
