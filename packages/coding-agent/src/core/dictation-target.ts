import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { stripBom } from "../utils/text.ts";
import {
	getSpeechConfiguration,
	hasSpeechDependencies,
	hasWhisperModel,
	isSpeechFile,
	type SpeechSetup,
	speechPacks,
} from "./speech-configuration.ts";

export type DictationTarget =
	| { kind: "original" }
	| { kind: "english" }
	| { kind: "language"; code: string; name: string; directory: string };

type LanguagePack = Extract<DictationTarget, { kind: "language" }>;
type TargetChoice = { argument: string; target: DictationTarget; setup?: true };
type TargetResolution = { kind: "selected"; target: DictationTarget } | { kind: "unavailable"; message: string };
type Configuration = ReturnType<typeof getSpeechConfiguration>;

const BUILTIN_ARGUMENTS = new Set(["cancel", "english", "en"]);

/** Default to English unless speech input is configured for Vosk only. */
export function defaultDictationTarget(): DictationTarget {
	const { whisper, vosk } = getSpeechConfiguration();
	return !whisper && vosk ? { kind: "original" } : { kind: "english" };
}

/** Label the selected dictation output. */
export function describeDictationTarget(target: DictationTarget): string {
	switch (target.kind) {
		case "original":
			return "Original transcription";
		case "english":
			return "English (en)";
		case "language":
			return `${target.name} (${target.code})`;
	}
}

/** Describe only the missing assets for an explicit request, without changing files or accessing the network. */
export async function getDictationSetup(argument: string, signal?: AbortSignal): Promise<SpeechSetup | undefined> {
	signal?.throwIfAborted();
	const reference = argument.trim().toLowerCase();
	const config = getSpeechConfiguration();
	if (reference === "cancel" && !config.whisper && config.vosk) return undefined;
	if (config.whisper && whisperIssue(config.whisper)) return undefined;
	let pack: SpeechSetup["pack"];
	let runtime = config.needsRuntime;
	if (!BUILTIN_ARGUMENTS.has(reference)) {
		const catalog = discoverLanguagePacks(config);
		if (catalog.issue) return undefined;
		const matches = findPacks(catalog.packs, reference);
		const installed = matches[0];
		if (installed) {
			if (matches.length > 1 || hasDuplicateCode(catalog.packs, installed.code)) return undefined;
			runtime ||= !config.managedPython && dirname(installed.directory) === config.managedPacks;
		} else {
			pack = speechPacks.find((item) => item.code === reference || item.name.toLowerCase() === reference);
			if (!pack) return undefined;
			runtime ||= !config.managedPython;
		}
	}
	if (!runtime && !config.managedPython) {
		runtime = !(await hasSpeechDependencies(config.python, !BUILTIN_ARGUMENTS.has(reference), signal));
		signal?.throwIfAborted();
	}
	if (!runtime && config.whisper && !pack) return undefined;
	return { root: config.root, runtime, whisper: !config.whisper, pack };
}

/** List installed targets and catalog choices that can be set up on first use. */
export function listDictationTargets(): { choices: TargetChoice[]; issues: string[] } {
	const config = getSpeechConfiguration();
	const choices: TargetChoice[] = [{ argument: "cancel", target: { kind: "original" } }];
	const issues: string[] = [];
	const invalid = config.whisper && whisperIssue(config.whisper);
	if (invalid) return { choices, issues: [invalid] };
	const needsBase = !config.whisper || config.needsRuntime;
	choices.push({ argument: "english", target: { kind: "english" }, setup: needsBase ? true : undefined });
	const catalog = discoverLanguagePacks(config);
	if (catalog.issue) return { choices, issues: [catalog.issue] };
	const duplicateCodes = new Set<string>();
	for (const pack of catalog.packs) {
		if (hasDuplicateCode(catalog.packs, pack.code)) {
			duplicateCodes.add(pack.code);
			continue;
		}
		const argument = [pack.code, pack.name.toLowerCase()].find(
			(alias) => !BUILTIN_ARGUMENTS.has(alias) && findPacks(catalog.packs, alias).length === 1,
		);
		const needsRuntime = dirname(pack.directory) === config.managedPacks && !config.managedPython;
		if (argument) choices.push({ argument, target: pack, setup: needsBase || needsRuntime ? true : undefined });
	}
	if (duplicateCodes.size)
		issues.push(
			`Duplicate translation packs for ${[...duplicateCodes].join(", ")}. Keep one pack per language code.`,
		);
	for (const pack of speechPacks) {
		if (findPacks(catalog.packs, pack.code).length || findPacks(catalog.packs, pack.name.toLowerCase()).length)
			continue;
		choices.push({
			argument: pack.code,
			setup: true,
			target: {
				kind: "language",
				code: pack.code,
				name: pack.name,
				directory: join(config.managedPacks, `en_${pack.code}`),
			},
		});
	}
	return { choices, issues };
}

/** Resolve a built-in target or a unique local pack by exact, case-insensitive name or code. */
export function resolveDictationTarget(argument: string): TargetResolution {
	const reference = argument.trim().toLowerCase();
	if (reference === "cancel") return { kind: "selected", target: { kind: "original" } };
	if (/[\\/]/.test(reference))
		return { kind: "unavailable", message: "Choose a translation target by name or code, not by path." };
	const config = getSpeechConfiguration();
	if (config.whisper) {
		const issue = whisperIssue(config.whisper);
		if (issue) return { kind: "unavailable", message: issue };
	}
	const english = reference === "english" || reference === "en";
	if (english && config.whisper) return { kind: "selected", target: { kind: "english" } };
	const { packs, issue } = discoverLanguagePacks(config);
	if (issue && !english) return { kind: "unavailable", message: issue };
	const matches = findPacks(packs, reference);
	const codes = new Set(matches.map((pack) => pack.code));
	if (codes.size > 1)
		return {
			kind: "unavailable",
			message: `Ambiguous translation target. Matching codes: ${[...codes].join(", ")}.`,
		};
	const pack = matches[0];
	if (pack && hasDuplicateCode(packs, pack.code))
		return {
			kind: "unavailable",
			message: `Multiple translation packs target ${pack.code}. Keep one extracted pack for this code.`,
		};
	if (pack && config.whisper) return { kind: "selected", target: pack };
	if (english || pack)
		return {
			kind: "unavailable",
			message: "Use /translate english to set up multilingual Whisper, or configure CREDNE_WHISPER_MODEL manually.",
		};
	return {
		kind: "unavailable",
		message:
			"No installed pack matches that language. Use /translate to see available targets, or provide a local English-to-target Argos pack.",
	};
}

function whisperIssue(directory: string): string | undefined {
	if (!isAbsoluteModelPath(directory))
		return "CREDNE_WHISPER_MODEL must be an absolute path to a multilingual faster-whisper model directory.";
	if (!hasWhisperModel(directory))
		return "The Whisper directory must contain model.bin, config.json, tokenizer.json and a vocabulary file. Correct or unset CREDNE_WHISPER_MODEL to use managed setup.";
	return undefined;
}

function discoverLanguagePacks(config: Configuration): { packs: LanguagePack[]; issue?: string } {
	if (!isAbsoluteModelPath(config.manualPacks))
		return { packs: [], issue: "CREDNE_TRANSLATION_MODELS must be an absolute directory path." };
	const packs: LanguagePack[] = [];
	const manual = resolve(config.manualPacks);
	for (const root of new Set([manual, config.managedPacks])) {
		const overridden = new Set(packs.map((pack) => pack.code));
		try {
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
				const pack = readLanguagePack(join(root, entry.name));
				if (pack && !overridden.has(pack.code)) packs.push(pack);
			}
		} catch (error) {
			if (
				(error as NodeJS.ErrnoException).code !== "ENOENT" ||
				(process.env.CREDNE_TRANSLATION_MODELS && root === manual)
			) {
				return {
					packs: [],
					issue: `Could not read translation packs at ${root}. Check the directory path and permissions.`,
				};
			}
		}
	}
	return {
		packs: packs.sort((left, right) => left.name.localeCompare(right.name) || left.code.localeCompare(right.code)),
	};
}

function readLanguagePack(directory: string): LanguagePack | undefined {
	try {
		const metadata = join(directory, "metadata.json");
		const info = statSync(metadata);
		if (!info.isFile() || info.size > 64 * 1024) return undefined;
		const value: unknown = JSON.parse(stripBom(readFileSync(metadata, "utf8")));
		if (
			typeof value !== "object" ||
			value === null ||
			!("from_code" in value) ||
			value.from_code !== "en" ||
			!("to_code" in value) ||
			typeof value.to_code !== "string" ||
			!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value.to_code) ||
			!("to_name" in value) ||
			typeof value.to_name !== "string" ||
			("type" in value && value.type !== "translate")
		)
			return undefined;
		const code = value.to_code.toLowerCase();
		const name = value.to_name.trim();
		if (code === "en" || !name || /[\\/\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name)) return undefined;
		if (!isSpeechFile(join(directory, "model", "model.bin")) || !isSpeechFile(join(directory, "sentencepiece.model")))
			return undefined;
		return { kind: "language", code, name, directory };
	} catch {
		return undefined;
	}
}

function findPacks(packs: LanguagePack[], reference: string): LanguagePack[] {
	const code = speechPacks.find((entry) => entry.name.toLowerCase() === reference)?.code;
	return packs.filter(
		(pack) => pack.code === reference || pack.code === code || pack.name.toLowerCase() === reference,
	);
}

function hasDuplicateCode(packs: LanguagePack[], code: string): boolean {
	return packs.filter((pack) => pack.code === code).length > 1;
}

function isAbsoluteModelPath(directory: string): boolean {
	return isAbsolute(directory) && (process.platform !== "win32" || parse(directory).root.length > 1);
}
