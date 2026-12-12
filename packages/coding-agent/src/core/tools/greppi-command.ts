// Keeps ordinary grep consumers separate from source excerpts displayed by the Bash tool.
import { sliceHead } from "./truncate.ts";

export interface GreppiCommand {
	command: string;
	/** The original invocation without the routing question, also valid inside Explorer. */
	lookup?: string;
	question?: string;
	source?: GreppiSource;
}

/** Only route a literal question on a single command. Bash still expands the original grep arguments. */
export function greppiCommand(command: string): GreppiCommand {
	const direct = command.trim();
	const words = direct.startsWith("greppi ") || direct.startsWith("greppi\t") ? commandWords(direct) : undefined;
	const questionMode = words?.[1]?.value === "--question";
	// Expansions are safe to leave to Bash after the literal greppi --question QUESTION -- prefix.
	if (!words || words.slice(0, questionMode ? 4 : undefined).some((word) => word.expanded)) {
		// A pipeline, redirect or compound command belongs to the shell. Neither routing nor filtering
		// can substitute text for bytes another command reads.
		const check = `[ "$#" -ge 4 ] && [ "$3" = -- ] && case "$2" in *[![:space:]]*) shift 3;; *) false;; esac || { echo 'greppi: expected --question QUESTION -- GREP_ARGS' >&2; return 2; }`;
		return {
			command: `greppi() { if [ "\${1-}" = --question ]; then ${check}; fi; command grep "$@"; }\n${command}`,
		};
	}

	let question: string | undefined;
	if (questionMode) {
		question = words[2]?.value;
		if (!question?.trim() || words[3]?.value !== "--" || !words[4])
			throw new Error("greppi: expected --question QUESTION -- GREP_ARGS");
		words.splice(1, 3);
	}
	const args = direct.slice(words[1]?.offset);
	const lookup = `greppi ${args}`;
	const source = words.some((word) => word.expanded)
		? undefined
		: sourceMode(words.slice(1).map((word) => word.value));
	// --null separates file names from numbers even when the name contains a colon. Context
	// flags here would change grep's binary detection on nonmatching lines in other encodings.
	return { command: `command grep ${source ? "-n --null " : ""}${args}`, lookup, question, source };
}

// Never execute reconstructed words or infer source paths from unexpanded arguments.
function commandWords(command: string) {
	const words: { value: string; offset: number; expanded: boolean }[] = [];
	for (let i = 0; i < command.length; ) {
		const offset = i;
		let value = "";
		let quote = "";
		let expanded = false;
		for (; i < command.length; i++) {
			const char = command[i];
			if (!quote && (char === " " || char === "\t")) break;
			if (char === quote) quote = "";
			else if (!quote && (char === "'" || char === '"')) quote = char;
			else if (quote !== "'" && char === "\\") {
				if (++i === command.length || command[i] === "\n") return;
				if (quote && !/["\\$`]/.test(command[i])) value += "\\";
				value += command[i];
			} else if (quote !== "'" && char === "$") {
				// Simple references only. Command substitutions and parameter operators stay in the shell.
				const variable = /^\$(?:[a-zA-Z_]\w*|\{[a-zA-Z_]\w*\})/.exec(command.slice(i));
				if (!variable) return;
				i += variable[0].length - 1;
				expanded = true;
			} else if (!quote && "*?[".includes(char)) expanded = true;
			else if ((quote !== "'" && char === "`") || (!quote && /[;&|<>()#{~\r\n]/.test(char))) return;
			else value += char;
		}
		if (quote) return;
		words.push({ value, offset, expanded });
		while (command[i] === " " || command[i] === "\t") i++;
	}
	return words;
}

// Only annotate known source modes. Counts, names, offsets, NUL data, explicit context and all
// unknown switches go straight to grep without changes. No pattern matching happens here.
function sourceMode(args: string[]): GreppiSource | undefined {
	let numbered = false;
	let recursive = false;
	let explicitPattern = false;
	let options = true;
	const operands: string[] = [];
	const patterns: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (options && arg === "--") options = false;
		else if (!options || !arg.startsWith("-") || arg === "-") operands.push(arg);
		else if (arg === "--line-number") numbered = true;
		else if (arg === "--recursive" || arg === "--dereference-recursive") recursive = true;
		else if (
			/^--(ignore-case|fixed-strings|extended-regexp|basic-regexp|perl-regexp|word-regexp|line-regexp|invert-match|with-filename|no-messages)$/.test(
				arg,
			)
		)
			continue;
		else if (/^--(include|exclude|exclude-dir|exclude-from|regexp|file)(=|$)/.test(arg)) {
			const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
			if (/^--(regexp|file)(=|$)/.test(arg)) explicitPattern = true;
			if (arg.startsWith("--regexp") && value) patterns.push(value);
		} else {
			const flags = /^-([nHrRiIEFGPsvwx]*)([ef].*)?$/.exec(arg);
			if (!flags) return;
			numbered ||= flags[1].includes("n");
			recursive ||= /[rR]/.test(flags[1]);
			if (flags[2]) {
				explicitPattern = true;
				const value = flags[2].slice(1) || args[++i];
				if (flags[2].startsWith("e") && value) patterns.push(value);
			}
		}
	}
	if (!explicitPattern) patterns.push(operands.shift() ?? "");
	if ((!operands.length && !recursive) || operands.includes("-")) return;
	return new GreppiSource(numbered, operands, patterns.join("\n"));
}

export interface SourceLine {
	path: string;
	number: number;
	text: string;
	match: boolean;
}

const colon = Buffer.from(":");

/** Collect numbered matches for the model while forwarding original bytes to scripts and spill files. */
export class GreppiSource {
	readonly lines: SourceLine[] = [];
	readonly patterns: string;
	readonly paths: string[];
	partial = false;
	diagnostic = "";
	private readonly numbered: boolean;
	private pending: Buffer = Buffer.alloc(0);
	private continuation = false;
	private remaining = 8 * 1024 * 1024;

	constructor(numbered: boolean, paths: string[], patterns: string) {
		this.numbered = numbered;
		this.paths = paths;
		this.patterns = patterns;
	}

	/** Flush once without data. Keep only a bounded prefix even for a single giant minified line. */
	read(data?: Buffer): Buffer {
		const bytes = data && this.pending.length ? Buffer.concat([this.pending, data]) : (data ?? this.pending);
		const raw: Buffer[] = [];
		let start = 0;
		while (start < bytes.length) {
			const newline = bytes.indexOf(10, start);
			if (newline < 0 && data && !this.continuation && bytes.length - start < 65536) break;
			const end = newline < 0 ? bytes.length : newline + 1;
			const row = bytes.subarray(start, end);
			start = end;
			const continued = this.continuation;
			this.continuation = newline < 0 && data !== undefined;
			if (continued) {
				raw.push(row);
				continue;
			}
			const prefix = row.indexOf(0) + 1;
			const record = /^(\d+):/.exec(row.toString("latin1", prefix, prefix + 24));
			if (!record) {
				// A binary notice can accompany thousands of normal hits. Keep a sample and
				// forward every byte, but never use paths from a mixed stream for more reads.
				this.diagnostic ||= row.toString("utf8", 0, 512);
				this.partial = true;
				raw.push(row);
				continue;
			}
			const content = prefix + record[0].length;
			if (prefix) raw.push(row.subarray(0, prefix - 1), colon);
			raw.push(row.subarray(this.numbered ? prefix : content));
			if (this.remaining <= 0) {
				this.partial = true;
				continue;
			}
			const path = prefix ? row.toString("utf8", 0, prefix - 1) : (this.paths[0] ?? ".");
			const text = row.toString("utf8", content, content + 2048).replace(/\r?\n$/, "");
			const excerpt = sliceHead(text, 512);
			this.lines.push({ path, number: Number(record[1]), text: excerpt, match: true });
			this.remaining -= path.length + excerpt.length + 64;
			if (text.length > 512) this.partial = true;
		}
		this.pending = bytes.subarray(start);
		return Buffer.concat(raw);
	}
}

export type ReadWindows = (command: string, onData: (data: Buffer) => void, signal: AbortSignal) => Promise<void>;

/** Read only shortlisted, regular files through the caller's own Bash backend. One pass per path
 * merges overlapping ranges. The anchor must still match before any context reaches Jev. */
export async function surroundingLines(
	matches: SourceLine[],
	read: ReadWindows,
	signal: AbortSignal,
): Promise<SourceLine[]> {
	const files = new Map<string, SourceLine[]>();
	for (const line of matches.slice(0, 12)) {
		if (line.path.includes("\uFFFD")) continue;
		const anchors = files.get(line.path) ?? [];
		anchors.push(line);
		files.set(line.path, anchors);
	}
	const groups = [...files.entries()];
	if (!groups.length) return [];
	// Pass each regular file as three arguments. Keep its original id if a preceding file vanished.
	const targets = groups.map(([path, anchors], id) => {
		const file = `'${path.startsWith("-") ? "./" : ""}${path.replaceAll("'", "'\\''")}'`;
		const numbers = anchors
			.map(({ number }) => number)
			.sort((a, b) => a - b)
			.join(" ");
		return `file=${file}; [ -f "$file" ] && set -- "$@" ${id} '${numbers}' "$file"`;
	});
	// One awk process reads forward through sorted windows. Explicit getline keeps paths like
	// name=value literal and never asks awk to process its own input files or read stdin.
	const command = `set --
${targets.join("\n")}
command awk 'BEGIN {
	for (i = 1; i < ARGC; i += 3) {
		id = ARGV[i]
		count = split(ARGV[i+1], anchors, " ")
		file = ARGV[i+2]
		n = 0
		for (j = 1; j <= count; j++) {
			while (n < anchors[j] + 50 && (getline line < file) > 0) {
				n++
				if (n >= anchors[j] - 50) print id ":" n ":" substr(line, 1, 512)
			}
		}
		close(file)
	}
}' "$@" </dev/null`;
	const chunks: Buffer[] = [];
	await read(command, (chunk) => chunks.push(chunk), signal);
	const windows = groups.map(() => new Map<number, string>());
	for (const row of Buffer.concat(chunks).toString("utf8").split(/\r?\n/)) {
		const record = /^(\d+):(\d+):(.*)$/.exec(row);
		if (record) windows[Number(record[1])]?.set(Number(record[2]), record[3]);
	}
	const matched = new Map<string, Set<number>>();
	for (const { path, number } of matches) {
		const numbers = matched.get(path) ?? new Set<number>();
		numbers.add(number);
		matched.set(path, numbers);
	}
	const context: SourceLine[] = [];
	for (const [id, [path, anchors]] of groups.entries()) {
		const window = windows[id];
		if (!anchors.every((line) => window.get(line.number) === line.text)) continue;
		for (const [number, text] of window) {
			if (!matched.get(path)?.has(number)) context.push({ path, number, text, match: false });
		}
	}
	return context;
}
