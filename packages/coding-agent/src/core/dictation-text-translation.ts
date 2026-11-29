// Translate finished English dictation with a local Argos package, keeping code and glossary terms verbatim.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { DictationTarget } from "./dictation-target.ts";
import { getSpeechConfiguration } from "./speech-configuration.ts";

type LanguageTarget = Extract<DictationTarget, { kind: "language" }>;
type Span = { start: number; end: number };
type Piece = { text: string; literal?: true };

const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

/** Translate the English transcript, or reject without returning an English or partial draft. */
export async function translateDictationText(
	text: string,
	terms: readonly string[],
	target: LanguageTarget,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	if (!text.trim()) return text;
	if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new Error("Dictation is too long. Try a shorter recording.");
	const request = JSON.stringify({
		code: target.code,
		directory: target.directory,
		sentences: splitSentences(text, findLiterals(text, terms)),
	});
	if (Buffer.byteLength(request) > MAX_REQUEST_BYTES)
		throw new Error("Dictation is too long. Try a shorter recording.");
	return runWorker(request, target, signal);
}

const codeLiterals =
	/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|`+|"(?:\\[^\r\n]|[^"\\\r\n])*"|(?<![\p{L}\p{M}\p{N}])'(?:\\[^\r\n]|[^'\\\r\n])*'(?![\p{L}\p{M}\p{N}])/gu;
const urls = /(?<![\p{L}\p{N}_])(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>"'`]+/giu;
const paths =
	/(?<![\p{L}\p{N}_])(?:[a-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|[\\/]{1,2}|[\p{L}\p{M}\p{N}_.~@%+$-]+[\\/])[\p{L}\p{M}\p{N}_.~@%+$-]+(?:[\\/][\p{L}\p{M}\p{N}_.~@%+$-]+)*[\\/]?/giu;
const flags = /(?<![\p{L}\p{N}_.-])(?:--[a-z][\w-]*|-[a-z])(?:=[^\s<>"'`),;]*)?(?![\p{L}\p{N}_-])/giu;
const identifiers =
	/(?<![\p{L}\p{M}\p{N}_$])(?:[$#]?\p{L}[\p{L}\p{M}\p{N}_$-]*|[_$][\p{L}\p{M}\p{N}_$]+|\.[a-z][\w-]*)(?:(?:\.|::)[\p{L}\p{M}\p{N}_$-]+)*(?:\(\))?(?![\p{L}\p{M}\p{N}_$])/gu;
const codeSpelling = /(?:[a-z\d][A-Z]|[A-Z]{2,}|[_$#]|\.|::|\(\)$|^(?:true|false|null|undefined)$)/u;
const abbreviation = /^(?:[a-z]\.)+[a-z]$/iu;
const numberLiterals = /(?<![\p{L}\p{M}\p{N}_])(?:0[xob][0-9a-f_]+|\d+(?:\.\d+){2,})(?![\p{L}\p{M}\p{N}_])/giu;

function findLiterals(text: string, terms: readonly string[]): Span[] {
	const spans: Span[] = [];
	for (const pattern of [codeLiterals, urls, paths, flags, identifiers, numberLiterals]) {
		for (const match of text.matchAll(pattern)) {
			const token = match[0];
			if (pattern === identifiers && (!codeSpelling.test(token) || abbreviation.test(token))) continue;
			const literal =
				pattern === urls
					? trimUrlSuffix(token)
					: pattern === paths || pattern === flags
						? token.replace(/[.,;:!?]+$/u, "")
						: token;
			if (literal) spans.push({ start: match.index, end: match.index + literal.length });
		}
	}
	for (const term of new Set(terms)) {
		const literal = term.trim().replace(/^(`+)([^`]+)\1$/u, "$2");
		if (!literal.trim()) continue;
		const pattern = new RegExp(
			`(?<![\\p{L}\\p{M}\\p{N}_])${literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{M}\\p{N}_])`,
			"gu",
		);
		for (const match of text.matchAll(pattern)) spans.push({ start: match.index, end: match.index + literal.length });
	}
	spans.sort((left, right) => left.start - right.start);
	const merged: Span[] = [];
	for (const span of spans) {
		const previous = merged.at(-1);
		if (previous && previous.end >= span.start) previous.end = Math.max(previous.end, span.end);
		else merged.push(span);
	}
	return merged;
}

function trimUrlSuffix(url: string): string {
	const balance = { ")": 0, "]": 0, "}": 0 };
	for (const char of url) {
		if (char === "(") balance[")"]++;
		else if (char === "[") balance["]"]++;
		else if (char === "{") balance["}"]++;
		else if (char === ")" || char === "]" || char === "}") balance[char]--;
	}
	let end = url.length;
	for (; end > 0; end--) {
		const last = url[end - 1];
		if (/[.,;:!?]/u.test(last)) continue;
		if ((last !== ")" && last !== "]" && last !== "}") || balance[last] >= 0) break;
		balance[last]++;
	}
	return url.slice(0, end);
}

function splitSentences(text: string, literals: Span[]): Piece[][] {
	const sentences: Piece[][] = [];
	let sentence: Piece[] = [];
	let offset = 0;
	let i = 0;
	for (const { segment, index } of sentenceSegmenter.segment(text)) {
		const end = index + segment.length;
		for (; i < literals.length && literals[i].end <= end; i++) {
			const literal = literals[i];
			if (offset < literal.start) sentence.push({ text: text.slice(offset, literal.start) });
			sentence.push({ text: text.slice(literal.start, literal.end), literal: true });
			offset = literal.end;
		}
		// Periods in code or a glossary phrase aren't sentence boundaries.
		if (i < literals.length && literals[i].start < end) continue;
		if (offset < end) sentence.push({ text: text.slice(offset, end) });
		sentences.push(sentence);
		sentence = [];
		offset = end;
	}
	return sentences;
}

function runWorker(request: string, target: LanguageTarget, signal: AbortSignal): Promise<string> {
	const config = getSpeechConfiguration();
	const python =
		dirname(target.directory) === config.managedPacks ? (config.managedPython ?? config.python) : config.python;
	const pythonError = "Could not run Python for dictation translation. Check PATH or CREDNE_SPEECH_PYTHON.";
	return new Promise((resolve, reject) => {
		const child = (() => {
			try {
				return spawn(python, ["-I", "-X", "utf8", "-c", WORKER_SCRIPT], {
					cwd: homedir(),
					windowsHide: true,
					stdio: ["pipe", "pipe", "ignore"],
				});
			} catch {
				throw new Error(pythonError);
			}
		})();
		const output: Buffer[] = [];
		let bytes = 0;
		let finished = false;
		const timeout = setTimeout(
			() => fail("Dictation translation timed out. Try a shorter recording or check the local model."),
			TIMEOUT_MS,
		).unref();

		function dispose(): boolean {
			if (finished) return false;
			finished = true;
			clearTimeout(timeout);
			signal.removeEventListener("abort", abort);
			process.off("exit", dispose);
			child.stdin.destroy();
			child.stdout.destroy();
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			return true;
		}

		function abort(): void {
			if (dispose()) reject(signal.reason);
		}

		function fail(message: string): void {
			if (dispose()) reject(new Error(message));
		}

		process.once("exit", dispose);
		signal.addEventListener("abort", abort, { once: true });
		child.on("error", () => fail(pythonError));
		child.stdin.on("error", () => fail("Could not send the dictation to Python. Check CREDNE_SPEECH_PYTHON."));
		child.stdout.on("error", () => fail("Could not read the dictation translation from Python."));
		child.stdout.on("data", (chunk: Buffer) => {
			if (finished) return;
			bytes += chunk.length;
			if (bytes > MAX_RESPONSE_BYTES) fail("The dictation translation was too large. Try a shorter recording.");
			else output.push(chunk);
		});
		child.on("close", (code) => {
			if (finished) return;
			if (code !== 0) {
				fail(workerError(code, target));
				return;
			}
			try {
				const result: unknown = JSON.parse(Buffer.concat(output, bytes).toString("utf8"));
				if (typeof result === "string" && result.trim()) {
					if (dispose()) resolve(result);
					return;
				}
			} catch {
				// The worker must return one complete JSON string.
			}
			fail("Python returned an invalid dictation translation. Check the local model and Python environment.");
		});
		if (signal.aborted) abort();
		else child.stdin.end(request);
	});
}

function workerError(code: number | null, target: LanguageTarget): string {
	switch (code) {
		case 10:
			return `The local Argos model must be an extracted English-to-${target.code} package with metadata.json, model/, and sentencepiece.model.`;
		case 11:
			return "Install ctranslate2 and sentencepiece in the Python environment selected by CREDNE_SPEECH_PYTHON.";
		case 12:
			return "Could not load the local Argos model on CPU. Check the extracted package and the ctranslate2 installation.";
		case 13:
			return "Dictation translation could not finish a complete sentence. Try a shorter sentence or put long code literals in backticks.";
		default:
			return "Dictation translation ended unexpectedly. Check the local model and CREDNE_SPEECH_PYTHON.";
	}
}

// Matches Argos' SentencePiece and CTranslate2 inference without its download or sentence-boundary dependencies.
const WORKER_SCRIPT = String.raw`
import json
from pathlib import Path
import re
import sys

PACKAGE, DEPENDENCIES, MODEL, TRANSLATION = range(10, 14)
SOURCE_LIMIT = 128
OUTPUT_LIMIT = 1024
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def has_words(text):
    return any(char.isalpha() for char in text)


def prepare(value, tokenizer):
    if not has_words(value):
        yield value, None, ""
        return
    core = value.strip()
    tokens = tokenizer.encode(core, out_type=str)
    if not tokens:
        raise ValueError("empty input tokens")
    if len(tokens) <= SOURCE_LIMIT:
        start = len(value) - len(value.lstrip())
        yield value[:start], tokens, value[start + len(core):]
        return

    # Preserve whole sentences normally. An oversized sentence breaks at a clause or word boundary.
    midpoint = len(value) // 2
    breaks = [match for match in re.finditer(r"\s+", value) if 0 < match.start() and match.end() < len(value)]
    if not breaks:
        raise ValueError("oversized unbroken input")
    cut = min(breaks, key=lambda match: abs(match.end() - midpoint) - (
        len(value) // 8 if value[match.start() - 1] in ",;:" else 0
    )).end()
    yield from prepare(value[:cut], tokenizer)
    yield from prepare(value[cut:], tokenizer)


def translate(values, translator, tokenizer, prefix):
    prepared = [list(prepare(value, tokenizer)) for value in values]
    sources = [tokens for parts in prepared for _, tokens, _ in parts if tokens is not None]
    results = iter(translator.translate_batch(
        sources,
        target_prefix=[[prefix]] * len(sources) if prefix else None,
        replace_unknowns=True,
        max_input_length=0,
        max_decoding_length=OUTPUT_LIMIT,
        return_end_token=True,
        max_batch_size=1024,
        batch_type="tokens",
        beam_size=4,
        length_penalty=0.2,
    ) if sources else [])

    def render(parts):
        for leading, tokens, trailing in parts:
            if tokens is None:
                yield leading
                continue
            hypothesis = next(results).hypotheses[0]
            if not hypothesis or hypothesis[-1] != "</s>" or len(hypothesis) >= OUTPUT_LIMIT:
                raise ValueError("unterminated translation")
            if prefix and hypothesis[0] != prefix:
                raise ValueError("missing target prefix")
            translated = tokenizer.decode_pieces(hypothesis[bool(prefix):-1]).replace("▁", " ").strip()
            if not translated or CONTROL.search(translated):
                raise ValueError("invalid translation")
            yield leading + translated + trailing

    return ["".join(render(parts)) for parts in prepared]


def translate_sentences(sentences, translator, tokenizer, prefix):
    pattern = re.compile(r"zxqv[0-9]+qzx")
    residue = re.compile(r"z[\s_-]*x[\s_-]*q[\s_-]*v|q[\s_-]*z[\s_-]*x", re.IGNORECASE)
    masked_sentences = []
    protected = []
    unmasked_sentences = []
    for pieces in sentences:
        placeholders = {}
        masked = []
        prose = False
        for piece in pieces:
            if piece.get("literal"):
                key = f"zxqv{len(placeholders)}qzx"
                placeholders[key] = piece["text"]
                masked.append(key)
            else:
                masked.append(piece["text"])
                prose = prose or has_words(piece["text"])
        # When the namespace occurs in the source, go straight to the literal-safe fallback.
        collision = placeholders and any(residue.search(piece["text"]) for piece in pieces)
        masked_sentences.append("".join(masked) if prose and not collision else "")
        protected.append(placeholders)
        unmasked_sentences.append(None if prose else "".join(piece["text"] for piece in pieces))

    translated = translate(masked_sentences, translator, tokenizer, prefix)
    fallback = []
    for i, value in enumerate(translated):
        if unmasked_sentences[i] is not None:
            continue
        placeholders = protected[i]
        if not placeholders:
            unmasked_sentences[i] = value
            continue
        found = pattern.findall(value)
        remainder = pattern.sub("", value)
        if (len(found) == len(placeholders) and set(found) == placeholders.keys()
                and has_words(remainder) and not residue.search(remainder)):
            unmasked_sentences[i] = pattern.sub(lambda match: placeholders[match[0]], value)
        else:
            fallback.append(i)

    # Re-translate the original prose, never the model's damaged placeholders.
    fragments = [piece["text"] for i in fallback for piece in sentences[i] if not piece.get("literal")]
    results = iter(translate(fragments, translator, tokenizer, prefix))
    for i in fallback:
        unmasked_sentences[i] = "".join(
            piece["text"] if piece.get("literal") else next(results) for piece in sentences[i]
        )
    return "".join(unmasked_sentences)


def main():
    request = json.load(sys.stdin)
    directory = Path(request["directory"])
    model = directory / "model"
    sentencepiece_model = directory / "sentencepiece.model"
    try:
        if not directory.is_absolute() or not (model / "model.bin").is_file() or not sentencepiece_model.is_file():
            return PACKAGE
        with (directory / "metadata.json").open("rb") as file:
            raw = file.read(64 * 1024 + 1)
        if len(raw) > 64 * 1024:
            return PACKAGE
        metadata = json.loads(raw)
        if (metadata["from_code"] != "en" or metadata["to_code"].lower() != request["code"].lower()
                or metadata.get("type", "translate") != "translate"):
            return PACKAGE
        prefix = metadata.get("target_prefix", "")
        if not isinstance(prefix, str):
            return PACKAGE
    except (AttributeError, KeyError, OSError, TypeError, ValueError):
        return PACKAGE

    try:
        import ctranslate2
        import sentencepiece
    except Exception:
        return DEPENDENCIES

    try:
        tokenizer = sentencepiece.SentencePieceProcessor(model_file=str(sentencepiece_model))
        translator = ctranslate2.Translator(str(model), device="cpu", compute_type="int8")
    except Exception:
        return MODEL

    try:
        print(json.dumps(translate_sentences(request["sentences"], translator, tokenizer, prefix)))
    except Exception:
        return TRANSLATION
    return 0


sys.exit(main())
`;
