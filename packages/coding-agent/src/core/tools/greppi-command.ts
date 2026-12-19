// Keeps ordinary grep consumers separate from source excerpts displayed by the Bash tool.
import { randomUUID } from "node:crypto";
import { DEFAULT_MAX_BYTES, sliceHead } from "./truncate.ts";

export interface GreppiCommand {
	command: string;
	invoked: boolean;
	/** The original invocation without the routing question, also valid inside Explorer. */
	lookup?: string;
	question?: string;
	source?: GreppiSource;
	script?: GreppiScript;
}

interface Word {
	value: string;
	offset: number;
	expanded: boolean;
}

interface CommandPart {
	words: Word[];
	end: number;
	separator: string;
}

/** Only route a literal question on a single command. Bash still expands the original grep arguments. */
export function greppiCommand(command: string): GreppiCommand {
	const direct = command.trim();
	const parts = commandWords(direct);
	const check = `[ "$#" -ge 4 ] && [ "$3" = -- ] && case "$2" in *[![:space:]]*) shift 3;; *) false;; esac || { echo 'greppi: expected --question QUESTION -- GREP_ARGS' >&2; return 2; }`;
	const wrapper = `greppi() { if [ "\${1-}" = --e ]; then shift; elif [ "\${1-}" = --question ]; then ${check}; fi; command grep "$@"; }\n`;
	const raw = {
		command: wrapper + command,
		invoked: parts
			? parts.some(({ words }) => words[0].value === "greppi")
			: /(?:^|[;&|\n(])\s*greppi(?:\s|$)/.test(direct),
	};
	if (!parts) return raw;
	const searches: GreppiCommand[] = [];
	let cursor = 0;
	let annotated = "";
	const marker = randomUUID();
	for (const [index, part] of parts.entries()) {
		const { words } = part;
		if (words[0].value !== "greppi") continue;
		if (!words[1] || words[1].value === "--e") return raw;
		const questionMode = words[1].value === "--question";
		if (words.slice(0, questionMode ? 4 : 2).some((word) => word.expanded)) return raw;
		const question = questionMode ? words[2]?.value : undefined;
		if (questionMode && (!question?.trim() || words[3]?.value !== "--" || !words[4])) {
			if (parts.length > 1) return raw;
			throw new Error("greppi: expected --question QUESTION -- GREP_ARGS");
		}
		const operands = words.slice(questionMode ? 4 : 1);
		const args = direct.slice(operands[0].offset, part.end).trimEnd();
		const expanded = operands.some((word) => word.expanded);
		const source = operands.some((word) => word.expanded && word.value.includes("$"))
			? undefined
			: sourceMode(
					operands.map((word) => word.value),
					parts[index - 1]?.separator === "|",
					expanded,
				);
		const search = {
			invoked: true,
			command: `command grep ${source && !source.verbatim ? "-n --null " : ""}${args}`,
			lookup: `greppi ${args}`,
			question,
			source,
		};
		if (parts.length === 1) return search;
		if (!source) return raw;
		let last = index;
		while (parts[last].separator === "|") {
			const next = parts[++last];
			if (
				!next ||
				!/^(?:head|tail)(?:\s+(?:-\d+|-n\s*\d+|--lines=\d+))?$/.test(
					direct.slice(next.words[0].offset, next.end).trimEnd(),
				)
			)
				return raw;
		}
		const end = parts[last].end;
		annotated += direct.slice(cursor, words[0].offset);
		annotated += `(command printf '\\000:${marker}${searches.length}:%s\\000' "$PWD"; trap 'command printf "\\000:${marker}\\000"' EXIT; ${search.command}${direct.slice(part.end, end)})`;
		searches.push(search);
		cursor = end;
	}
	if (!searches.length) return raw;
	return { ...raw, script: new GreppiScript(wrapper + annotated + direct.slice(cursor), `\0:${marker}`, searches) };
}

// Never execute reconstructed words or infer source paths from unexpanded arguments.
function commandWords(command: string) {
	const parts: CommandPart[] = [];
	let words: Word[] = [];
	for (let i = 0; i < command.length; ) {
		if (";&|\n".includes(command[i])) {
			if (!words.length || (command[i] === "&" && command[i + 1] !== "&")) return;
			const separator =
				command.startsWith("&&", i) || command.startsWith("||", i) ? command.slice(i, i + 2) : command[i];
			parts.push({ words, end: i, separator });
			i += separator.length;
			while (command[i] === " " || command[i] === "\t" || command[i] === "\n") i++;
			words = [];
			continue;
		}
		const offset = i;
		let value = "";
		let quote = "";
		let expanded = false;
		for (; i < command.length; i++) {
			const char = command[i];
			if (!quote && " \t;&|\n".includes(char)) break;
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
				value += variable[0];
				expanded = true;
			} else if (!quote && "*?[".includes(char)) {
				expanded = true;
				value += char;
			} else if (!quote && char === "{") {
				if (!value && /\s/.test(command[i + 1])) return;
				expanded = true;
				value += char;
			} else if ((quote !== "'" && char === "`") || (!quote && /[<>()#~\r]/.test(char))) return;
			else value += char;
		}
		if (quote) return;
		words.push({ value, offset, expanded });
		while (command[i] === " " || command[i] === "\t") i++;
	}
	if (words.length) parts.push({ words, end: command.length, separator: "" });
	else if (parts.at(-1)?.separator !== ";") return;
	return parts;
}

function sourceMode(args: string[], piped: boolean, verbatim: boolean): GreppiSource | undefined {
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
		else if (arg === "--no-filename") verbatim = true;
		else if (/^(-[nhHrRiIEFGPsvwx]*[ABC]|--(after-|before-)?context)$/.test(arg)) {
			if (!/^\d+$/.test(args[++i] ?? "")) return;
			verbatim = true;
		} else if (/^(-[nhHrRiIEFGPsvwx]*[ABC]|--(after-|before-)?context=)\d+$/.test(arg)) verbatim = true;
		else if (arg === "-m" || arg === "--max-count") {
			if (!/^\d+$/.test(args[++i] ?? "")) return;
		} else if (/^(?:-m|--max-count=)\d+$/.test(arg)) continue;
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
			const flags = /^-([nhHrRiIEFGPsvwx]*)([ef].*)?$/.exec(arg);
			if (!flags) return;
			verbatim ||= flags[1].includes("h");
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
	const stdin = (!operands.length && !recursive) || (operands.length === 1 && operands[0] === "-");
	if (stdin ? !piped : operands.includes("-")) return;
	return new GreppiSource(numbered, operands, patterns.join("\n"), stdin, verbatim);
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
	readonly stdin: boolean;
	readonly verbatim: boolean;
	directory?: string;
	private readonly numbered: boolean;
	private pending: Buffer = Buffer.alloc(0);
	private continuation = false;
	private remaining = 8 * 1024 * 1024;

	constructor(numbered: boolean, paths: string[], patterns: string, stdin: boolean, verbatim: boolean) {
		this.verbatim = verbatim;
		this.stdin = stdin;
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
			if (this.verbatim) {
				raw.push(row);
				if (row.includes(0)) this.diagnostic = "Binary output";
				if (this.remaining <= 0) this.partial = true;
				else {
					const text = row.toString("utf8", 0, 2048).replace(/\r?\n$/, "");
					this.lines.push({ path: "", number: this.lines.length + 1, text, match: true });
					this.remaining -= text.length + 64;
					if (row.length > 2048) this.partial = true;
				}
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
			const path = prefix
				? row.toString("utf8", 0, prefix - 1)
				: this.stdin
					? "(standard input)"
					: (this.paths[0] ?? ".");
			this.add(path, Number(record[1]), row.toString("utf8", content, content + 2048).replace(/\r?\n$/, ""));
		}
		this.pending = bytes.subarray(start);
		return Buffer.concat(raw);
	}

	/** Keep one numbered match within the collection budget, at most 512 characters of it. */
	add(path: string, number: number, text: string): void {
		if (this.remaining <= 0) {
			this.partial = true;
			return;
		}
		const excerpt = sliceHead(text, 512);
		this.lines.push({ path, number, text: excerpt, match: true });
		this.remaining -= path.length + excerpt.length + 64;
		if (text.length > 512) this.partial = true;
	}
}

class GreppiScript {
	readonly command: string;
	readonly output: (string | GreppiCommand)[] = [];
	private readonly marker: string;
	private readonly searches: GreppiCommand[];
	private pending: Buffer = Buffer.alloc(0);
	private active?: GreppiSource;
	private plain: Buffer[] = [];
	private remaining = DEFAULT_MAX_BYTES;

	constructor(command: string, marker: string, searches: GreppiCommand[]) {
		this.command = command;
		this.marker = marker;
		this.searches = searches;
	}

	read(data?: Buffer): Buffer {
		const bytes = data && this.pending.length ? Buffer.concat([this.pending, data]) : (data ?? this.pending);
		const raw: Buffer[] = [];
		let offset = 0;
		while (offset < bytes.length) {
			const start = bytes.indexOf(this.marker, offset);
			const header = start + this.marker.length;
			const end = start < 0 ? -1 : bytes.indexOf(0, header);
			const limit =
				start >= 0 && (data || end >= 0)
					? start
					: data
						? Math.max(offset, bytes.length - this.marker.length + 1)
						: bytes.length;
			const chunk = bytes.subarray(offset, limit);
			if (this.active) {
				if (chunk.length) raw.push(this.active.read(chunk));
				if (end >= 0) raw.push(this.active.read());
			} else if (chunk.length) {
				raw.push(chunk);
				this.remaining -= chunk.length;
				if (this.remaining >= 0) this.plain.push(chunk);
			}
			offset = limit;
			if (end < 0) break;
			this.flushPlain();
			if (end === header) this.active = undefined;
			else {
				const separator = bytes.indexOf(58, header);
				const search = this.searches[Number(bytes.toString("ascii", header, separator))];
				this.active = search.source;
				if (this.active) this.active.directory = bytes.toString("utf8", separator + 1, end);
				this.output.push(search);
			}
			offset = end + 1;
		}
		this.pending = bytes.subarray(offset);
		if (!data) {
			if (this.active) raw.push(this.active.read());
			this.flushPlain();
			if (this.remaining < 0 || this.active) this.output.length = 0;
		}
		return Buffer.concat(raw);
	}

	private flushPlain() {
		if (this.plain.length) this.output.push(Buffer.concat(this.plain).toString("utf8"));
		this.plain = [];
	}
}

export type ReadWindows = (command: string, onData: (data: Buffer) => void, signal: AbortSignal) => Promise<void>;

/** How many shortlisted hits get surrounding lines for Jev. */
export const contextAnchors = 12;

/** Read only shortlisted, regular files through the caller's own Bash backend. One pass per path
 * merges overlapping ranges. The anchor must still match before any context reaches Jev. */
export async function surroundingLines(
	matches: SourceLine[],
	read: ReadWindows,
	signal: AbortSignal,
	directory?: string,
): Promise<SourceLine[]> {
	const files = new Map<string, SourceLine[]>();
	for (const line of matches.slice(0, contextAnchors)) {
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
	const changeDirectory = directory ? `command cd -- '${directory.replaceAll("'", "'\\''")}' || exit 1\n` : "";
	const command = `${changeDirectory}set --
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
