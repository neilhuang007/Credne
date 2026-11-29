import { execFile } from "node:child_process";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir } from "../config.ts";

export interface SpeechPack {
	code: string;
	name: string;
	version: string;
}

export interface SpeechSetup {
	root: string;
	runtime: boolean;
	whisper: boolean;
	pack?: SpeechPack;
}

// English-source SentencePiece packs from argospm-index; sizes are compressed MiB.
const catalog: [code: string, name: string, version: string, mib: number][] = [
	["sq", "Albanian", "1_9", 66],
	["ar", "Arabic", "1_0", 84],
	["az", "Azerbaijani", "1_5", 119],
	["eu", "Basque", "1_9", 72],
	["bn", "Bengali", "1_9", 68],
	["bg", "Bulgarian", "1_9", 69],
	["ca", "Catalan", "1_9", 69],
	["zh", "Chinese", "1_9", 67],
	["zt", "Chinese (traditional)", "1_9", 67],
	["nl", "Dutch", "1_8", 68],
	["eo", "Esperanto", "1_5", 119],
	["et", "Estonian", "1_9", 149],
	["fi", "Finnish", "1_9", 66],
	["fr", "French", "1_9", 62],
	["gl", "Galician", "1_9", 72],
	["de", "German", "1_3", 144],
	["el", "Greek", "1_9", 66],
	["he", "Hebrew", "1_5", 120],
	["hi", "Hindi", "1_1", 102],
	["ga", "Irish", "1_1", 94],
	["it", "Italian", "1_0", 84],
	["ja", "Japanese", "1_1", 115],
	["ko", "Korean", "1_1", 115],
	["ky", "Kyrgyz", "1_4", 155],
	["lv", "Latvian", "1_9", 65],
	["ms", "Malay", "1_9", 66],
	["nb", "Norwegian", "1_9", 63],
	["fa", "Persian", "1_5", 118],
	["pt", "Portuguese", "1_9", 63],
	["pb", "Portuguese (Brazil)", "1_9", 63],
	["ro", "Romanian", "1_9", 68],
	["ru", "Russian", "1_9", 187],
	["sk", "Slovak", "1_9", 68],
	["sl", "Slovenian", "1_9", 66],
	["es", "Spanish", "1_0", 83],
	["sw", "Swahili", "1_11", 72],
	["sv", "Swedish", "1_5", 103],
	["tl", "Tagalog", "1_9", 66],
	["th", "Thai", "1_9", 64],
	["tr", "Turkish", "1_5", 119],
	["uk", "Ukrainian", "1_4", 114],
	["ur", "Urdu", "1_9", 66],
	["vi", "Vietnamese", "1_9", 65],
];

export const speechPacks = catalog.map(([code, name, version, mib]) => ({ code, name, version, mib }));

export function isSpeechSetupOffline(): boolean {
	return /^(?:1|true|yes|on)$/i.test(process.env.PI_OFFLINE?.trim() ?? "");
}

export function describeSpeechSetup(setup: SpeechSetup): string {
	const items: string[] = [];
	if (setup.runtime) items.push("speech packages from PyPI into a private Python environment");
	if (setup.whisper) items.push("the multilingual Whisper small model from Hugging Face (~0.5 GB)");
	if (setup.pack) {
		const pack = speechPacks.find(({ code }) => code === setup.pack?.code);
		items.push(`the English-to-${setup.pack.name} model from Argos${pack ? ` (~${pack.mib} MiB)` : ""}`);
	}
	return `Download ${items.join(" and ")} to ${setup.root}? Once installed, speech processing works offline. No audio is recorded during setup.`;
}

export function hasWhisperModel(directory: string): boolean {
	return (
		["model.bin", "config.json", "tokenizer.json"].every((file) => isSpeechFile(join(directory, file))) &&
		["vocabulary.json", "vocabulary.txt"].some((file) => isSpeechFile(join(directory, file)))
	);
}

export function isSpeechFile(path: string): boolean {
	try {
		const info = statSync(path);
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

export function getSpeechConfiguration() {
	const root = resolve(getAgentDir(), "speech");
	const models = join(homedir(), "Models");
	const explicitWhisper = process.env.CREDNE_WHISPER_MODEL;
	const vosk = process.env.CREDNE_VOSK_MODEL;
	const managedPython = readManagedPython(root);
	const documentedPython = venvPython(join(homedir(), ".credne-speech-multi"));
	const whisper =
		explicitWhisper || [join(root, "whisper-small"), join(models, "faster-whisper-small")].find(hasWhisperModel);
	const localPython = managedPython || (isSpeechFile(documentedPython) ? documentedPython : undefined);
	const explicitPython = process.env.CREDNE_SPEECH_PYTHON;
	const systemPython = process.platform === "win32" ? "python" : "python3";
	const python = whisper
		? managedPython || explicitPython || localPython || systemPython
		: explicitPython || systemPython;
	const managedPacks = join(root, "translations");
	const manualPacks = process.env.CREDNE_TRANSLATION_MODELS || join(models, "credne-translation");
	return {
		root,
		whisper,
		vosk,
		python,
		managedPython,
		managedPacks,
		manualPacks,
		needsRuntime: !explicitWhisper && !localPython && !explicitPython,
	};
}

const verifiedInterpreters = new Set<string>();

export async function hasSpeechDependencies(
	python: string,
	needsTranslation: boolean,
	signal?: AbortSignal,
): Promise<boolean> {
	signal?.throwIfAborted();
	const key = `${python}\0${needsTranslation}`;
	if (verifiedInterpreters.has(key)) return true;
	const imports = needsTranslation
		? "faster_whisper, sounddevice, sentencepiece, ctranslate2"
		: "faster_whisper, sounddevice";
	return new Promise((resolve) => {
		execFile(
			python,
			["-I", "-B", "-c", `import ${imports}`],
			{
				cwd: homedir(),
				env: { ...process.env, HF_HUB_OFFLINE: "1" },
				signal,
				windowsHide: true,
				timeout: 10_000,
				maxBuffer: 65536,
			},
			(error) => {
				if (!error) verifiedInterpreters.add(key);
				resolve(!error);
			},
		);
	});
}

export function readManagedPython(root: string): string | undefined {
	try {
		const marker = join(root, "runtime-v1.txt");
		const info = lstatSync(marker);
		if (!info.isFile() || info.size > 128) return undefined;
		const name = readFileSync(marker, "utf8").trim();
		if (!/^env-v1-[\w-]+$/.test(name) || !lstatSync(join(root, name)).isDirectory()) return undefined;
		const python = venvPython(join(root, name));
		return isSpeechFile(python) ? python : undefined;
	} catch {
		return undefined;
	}
}

function venvPython(directory: string): string {
	return process.platform === "win32" ? join(directory, "Scripts", "python.exe") : join(directory, "bin", "python");
}
