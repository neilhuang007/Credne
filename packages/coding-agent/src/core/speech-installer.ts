// Install only the local speech assets requested after consent; never use the active interpreter for pip.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, parse } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { isSpeechSetupOffline, readManagedPython, type SpeechSetup } from "./speech-configuration.ts";

export interface SpeechInstallProgress {
	message: string;
	receivedBytes?: number;
	totalBytes?: number;
}

type SetupContext = { root: string; progress: (event: SpeechInstallProgress) => void; signal: AbortSignal };
type Pack = NonNullable<SpeechSetup["pack"]>;
type WhisperFile = { name: string; bytes: number; sha256: string };

const WINDOWS = process.platform === "win32";
const RUNTIME_MARKER = "runtime-v1.txt";
const MiB = 1024 * 1024;
const PACK_MAX_BYTES = 256 * MiB;
const RUNTIME_PACKAGES = ["faster-whisper==1.2.1", "sounddevice==0.5.6", "sentencepiece==0.2.3"];
const WHISPER_REVISION = "536b0662742c02347bc0e980a01041f333bce120";
const WHISPER_FILES: readonly WhisperFile[] = [
	{ name: "config.json", bytes: 2370, sha256: "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828" },
	{
		name: "tokenizer.json",
		bytes: 2203239,
		sha256: "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
	},
	{
		name: "vocabulary.txt",
		bytes: 459861,
		sha256: "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
	},
	{ name: "model.bin", bytes: 483546902, sha256: "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671" },
];
const WHISPER_HOSTS = [
	"huggingface.co",
	"us.aws.cdn.hf.co",
	"cas-bridge.xethub.hf.co",
	"cdn-lfs.huggingface.co",
	"cdn-lfs.hf.co",
	"cdn-lfs-us-1.hf.co",
	"cdn-lfs-eu-1.hf.co",
];

/** Set up verified local assets. The caller must already have obtained consent for these downloads. */
export async function installSpeechAssets(
	request: SpeechSetup,
	progress: SetupContext["progress"],
	signal: AbortSignal,
): Promise<void> {
	signal.throwIfAborted();
	if (!request.runtime && !request.whisper && !request.pack) return;
	checkOnline();
	if (!absolutePath(request.root)) throw new Error("The managed speech directory must be an absolute path.");
	if (
		request.pack &&
		(!/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(request.pack.code) ||
			request.pack.code === "en" ||
			!/^\d{1,3}(?:_\d{1,3}){1,3}$/.test(request.pack.version))
	) {
		throw new Error("Invalid English-source Argos package code or version.");
	}

	const context = { root: request.root, progress, signal };
	await ensureDirectory(request.root);
	const staging = await mkdtemp(join(request.root, ".setup-"));
	try {
		const python = request.runtime ? await installRuntime(staging, context) : undefined;
		if (request.pack) await installPack(request.pack, staging, context, python);
		signal.throwIfAborted();
		if (request.whisper) await installWhisper(staging, context);
	} finally {
		await removeStaging(staging);
	}
}

async function installRuntime(staging: string, context: SetupContext): Promise<string> {
	const existing = readManagedPython(context.root);
	if (existing) return existing;
	const marker = join(context.root, RUNTIME_MARKER);
	const current = await pathStat(marker);
	if (current && !current.isFile()) throw new Error("The managed speech runtime marker is not a regular file.");

	context.progress({ message: "Looking for an installed Python 3.10–3.13…" });
	const env = await mkdtemp(join(context.root, "env-v1-"));
	const python = venvPython(env);
	let published = false;
	try {
		await createRuntimeEnvironment(env, context);
		context.progress({ message: "Installing the speech packages into the private Python environment…" });
		checkOnline();
		await runProgram(
			python,
			[
				"-I",
				"-B",
				"-X",
				"utf8",
				"-m",
				"pip",
				"--isolated",
				"--disable-pip-version-check",
				"--no-cache-dir",
				"--no-input",
				"--timeout",
				"30",
				"--retries",
				"2",
				"install",
				"--no-compile",
				"--only-binary=:all:",
				"--index-url",
				"https://pypi.org/simple",
				...RUNTIME_PACKAGES,
			],
			"Installing speech Python wheels",
			10 * 60_000,
			context,
		);
		context.progress({ message: "Verifying the speech Python packages…" });
		await runProgram(
			python,
			[
				"-I",
				"-B",
				"-X",
				"utf8",
				"-c",
				"import sys, faster_whisper, ctranslate2, sounddevice, sentencepiece; from importlib.metadata import version; " +
					"assert all(version(name) == expected for name, expected in (pin.split('==') for pin in sys.argv[1:]))",
				...RUNTIME_PACKAGES,
			],
			"Verifying speech packages (including sounddevice/PortAudio)",
			60_000,
			context,
		);

		const temporaryMarker = join(staging, RUNTIME_MARKER);
		await writeFile(temporaryMarker, `${basename(env)}\n`, { flag: "wx", mode: 0o600 });
		context.signal.throwIfAborted();
		const concurrent = readManagedPython(context.root);
		if (concurrent) return concurrent;
		// A venv contains absolute paths, so publish only its name, not a relocated directory.
		await rename(temporaryMarker, marker);
		published = true;
		return python;
	} finally {
		if (!published) await removeStaging(env);
	}
}

async function createRuntimeEnvironment(env: string, context: SetupContext): Promise<void> {
	let failure: unknown;
	for await (const python of pythonSeeds(context)) {
		context.progress({ message: "Creating a private speech Python environment…" });
		try {
			await runProgram(
				python,
				["-I", "-S", "-B", "-X", "utf8", "-m", "venv", env],
				"Creating the speech Python environment",
				120_000,
				context,
			);
			return;
		} catch (error) {
			context.signal.throwIfAborted();
			failure = error;
			// venv may have created files before reporting failure. Only reset our own unpublished directory.
			await rm(env, { recursive: true, force: true, maxRetries: 3 });
			await mkdir(env, { mode: 0o700 });
		}
	}
	if (failure) throw failure;
	throw new Error(
		"Speech setup needs an installed Python 3.10–3.13. Install Python with venv support or set CREDNE_SPEECH_PYTHON to its interpreter.",
	);
}

async function* pythonSeeds(context: SetupContext): AsyncGenerator<string> {
	const configured = process.env.CREDNE_SPEECH_PYTHON;
	const commands = [
		...(configured && (absolutePath(configured) || /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(configured))
			? [configured]
			: []),
		"python3.12",
		"python3.11",
		"python3.13",
		"python3.10",
		"python3",
		"python",
	];
	const seen = new Set<string>();
	for (const command of commands) {
		const python = await probePython(command, context);
		if (python && !seen.has(python)) {
			seen.add(python);
			yield python;
		}
	}
	if (WINDOWS) {
		// Listing is local-only; asking py to run a missing tag can invoke the Python installer.
		const launcher = await executableOnPath("py", "list-installed-python");
		const installed = launcher && (await tryProgram(launcher, ["-0p"], context));
		for (const version of ["3.12", "3.11", "3.13", "3.10"]) {
			for (const line of installed?.split(/\r?\n/) ?? []) {
				const match = /^\s*(-\S+)\s+(?:\*\s+)?(\S.*)$/.exec(line);
				if (!match || !match[1].includes(version)) continue;
				const installedPath = match[2].trim().replace(/^"(.*)"$/, "$1");
				if (!absolutePath(installedPath)) continue;
				const python = await probePython(installedPath, context);
				if (python && !seen.has(python)) {
					seen.add(python);
					yield python;
				}
			}
		}
	}
	const uv = await executableOnPath("uv");
	if (!uv) return;
	const found = await tryProgram(
		uv,
		[
			"--offline",
			"--no-cache",
			"--no-config",
			"python",
			"find",
			"--no-project",
			"--no-python-downloads",
			">=3.10,<3.14",
		],
		context,
	);
	if (!found || !absolutePath(found)) return;
	const python = await probePython(found, context);
	if (python && !seen.has(python)) yield python;
}

async function probePython(command: string, context: SetupContext): Promise<string | undefined> {
	// Probe the Windows launcher only through the list-only operation above.
	if (WINDOWS && /^py(?:\.exe)?$/i.test(basename(command))) return undefined;
	const executable = await executableOnPath(command);
	if (!executable) return undefined;
	const output = await tryProgram(
		executable,
		[
			"-I",
			"-S",
			"-B",
			"-X",
			"utf8",
			"-c",
			"import sys; assert (3, 10) <= sys.version_info[:2] <= (3, 13); print(sys._base_executable)",
		],
		context,
	);
	return output && absolutePath(output) ? output : undefined;
}

async function executableOnPath(command: string, purpose?: "list-installed-python"): Promise<string | undefined> {
	if (absolutePath(command)) {
		// Don't invoke Windows Store aliases, even if configured explicitly.
		return WINDOWS && (!/\.exe$/i.test(command) || /[\\/]WindowsApps[\\/][^\\/]+$/i.test(command))
			? undefined
			: command;
	}
	const filename = WINDOWS && !/\.exe$/i.test(command) ? `${command}.exe` : command;
	for (const entry of process.env.PATH?.split(delimiter) ?? []) {
		const directory = WINDOWS ? entry.replace(/^"(.*)"$/, "$1") : entry;
		// Windows Store aliases can open the installer instead of running an existing Python.
		if (!absolutePath(directory) || (WINDOWS && !purpose && /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i.test(directory)))
			continue;
		const path = join(directory, filename);
		try {
			if (!(await stat(path)).isFile()) continue;
			await access(path, constants.X_OK);
			return path;
		} catch {
			// Try the next PATH entry if this one is missing or cannot be executed.
		}
	}
	return undefined;
}

async function tryProgram(command: string, args: string[], context: SetupContext): Promise<string | undefined> {
	try {
		return await runProgram(command, args, "Finding an installed Python", 8_000, context);
	} catch {
		context.signal.throwIfAborted();
		return undefined;
	}
}

function runProgram(
	command: string,
	args: string[],
	task: string,
	timeoutMs: number,
	context: SetupContext,
): Promise<string> {
	context.signal.throwIfAborted();
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) => !/^(?:_*python|pip_|uv_|pylauncher_|__pyvenv_launcher__$)/i.test(key),
		),
	);
	// Isolated pip alone still loads global and per-venv config. No config may add an index or trusted host.
	env.PIP_CONFIG_FILE = WINDOWS ? "nul" : "/dev/null";
	env.PYTHON_MANAGER_AUTOMATIC_INSTALL = "0";
	// venv starts ensurepip itself, so its child does not inherit the parent interpreter's -B flag.
	env.PYTHONDONTWRITEBYTECODE = "1";

	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: context.root,
			env,
			windowsHide: true,
			detached: !WINDOWS,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let cancellation: Promise<void> | undefined;
		let timedOut = false;
		const abort = () => {
			if (cancellation || !child.pid) return;
			const running = child.exitCode === null && child.signalCode === null;
			cancellation = (!WINDOWS || running ? killProcessTree(child.pid) : Promise.resolve()).finally(() => {
				child.kill("SIGKILL");
				// Inherited pipes can keep close pending even after the original process has exited.
				child.stdout.destroy();
				child.stderr.destroy();
			});
		};
		const timeout = setTimeout(() => {
			timedOut = true;
			abort();
		}, timeoutMs).unref();
		context.signal.addEventListener("abort", abort, { once: true });
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout = (stdout + chunk).slice(-8192);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-8192);
		});
		let spawnError: Error | undefined;
		child.on("error", (error) => {
			spawnError = error;
		});
		child.once("close", (code) => {
			clearTimeout(timeout);
			context.signal.removeEventListener("abort", abort);
			void Promise.resolve(cancellation).then(() => {
				if (context.signal.aborted) reject(context.signal.reason);
				else if (timedOut) reject(new Error(`${task} timed out.`));
				else if (spawnError) reject(new Error(`${task} could not start: ${spawnError.message}`));
				else if (code !== 0) {
					const detail = (stderr || stdout)
						.trim()
						.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, " ")
						.slice(-600);
					reject(new Error(`${task} failed${detail ? `: ${detail}` : "."}`));
				} else resolve(stdout.trim());
			}, reject);
		});
		if (context.signal.aborted) abort();
	});
}

async function killProcessTree(pid: number): Promise<void> {
	if (!WINDOWS) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			/* The process group may have exited. */
		}
		return;
	}
	const systemRoot = process.env.SystemRoot;
	if (systemRoot && absolutePath(systemRoot)) {
		// venv/ensurepip and the Windows venv launcher can have children writing into staging.
		await new Promise<void>((resolve) => {
			execFile(
				join(systemRoot, "System32", "taskkill.exe"),
				["/pid", String(pid), "/t", "/f"],
				{
					windowsHide: true,
					timeout: 5_000,
				},
				() => resolve(),
			);
		});
	}
}

async function installWhisper(staging: string, context: SetupContext): Promise<void> {
	const target = join(context.root, "whisper-small");
	const verify = async () => {
		if (!(await pathStat(target))?.isDirectory()) throw new Error("The Whisper model path is not a directory.");
		for (const file of WHISPER_FILES) {
			const path = join(target, file.name);
			const info = await pathStat(path);
			if (!info?.isFile() || info.size !== file.bytes) throw new Error(`Invalid pinned Whisper file: ${file.name}.`);
			const hash = createHash("sha256");
			for await (const chunk of createReadStream(path, { signal: context.signal })) hash.update(chunk);
			if (hash.digest("hex") !== file.sha256) throw new Error(`Invalid pinned Whisper file: ${file.name}.`);
		}
	};
	if (await pathStat(target)) {
		context.progress({ message: "Verifying the existing Whisper small model…" });
		await verify();
		return;
	}

	const directory = join(staging, "whisper-small");
	await mkdir(directory);
	const totalBytes = WHISPER_FILES.reduce((sum, file) => sum + file.bytes, 0);
	let offset = 0;
	for (const file of WHISPER_FILES) {
		const url = `https://huggingface.co/Systran/faster-whisper-small/resolve/${WHISPER_REVISION}/${file.name}`;
		const { bytes, sha256 } = await download(
			url,
			WHISPER_HOSTS,
			join(directory, file.name),
			file.bytes,
			`Whisper ${file.name}`,
			context,
			{ offset, totalBytes },
		);
		if (bytes !== file.bytes || sha256 !== file.sha256)
			throw new Error(`Downloaded Whisper ${file.name} does not match the pinned revision.`);
		offset += bytes;
	}
	context.progress({ message: "Activating the verified Whisper model…" });
	await publishDirectory(directory, target, verify, context);
}

async function installPack(pack: Pack, staging: string, context: SetupContext, python?: string): Promise<void> {
	python ??= readManagedPython(context.root);
	if (!python) {
		for await (const seed of pythonSeeds(context)) {
			python = seed;
			break;
		}
	}
	if (!python) throw new Error("An installed Python 3.10–3.13 is needed to extract the Argos translation model.");

	const parent = join(context.root, "translations");
	await ensureDirectory(parent);
	const pair = `en_${pack.code}`;
	const target = join(parent, pair);
	const checkPack = (path: string, archive = "") =>
		runProgram(
			python,
			[
				"-I",
				"-S",
				"-B",
				"-X",
				"utf8",
				"-c",
				ARGOS_EXTRACTOR,
				path,
				pack.code,
				pack.version.replaceAll("_", "."),
				archive,
			],
			`Verifying the English-to-${pack.code} Argos model`,
			120_000,
			context,
		);
	if (await pathStat(target)) {
		context.progress({ message: `Verifying the existing ${pack.name} translation model…` });
		await checkPack(target);
		return;
	}
	const archive = join(staging, "pack.zip");
	await download(
		`https://argos-net.com/v1/translate-${pair}-${pack.version}.argosmodel`,
		["argos-net.com"],
		archive,
		PACK_MAX_BYTES,
		`English-to-${pack.name} model`,
		context,
	);
	context.progress({ message: `Extracting and verifying the ${pack.name} translation model…` });
	const directory = join(staging, pair);
	await checkPack(directory, archive);
	await publishDirectory(directory, target, () => checkPack(target), context);
}

async function download(
	url: string,
	hosts: readonly string[],
	destination: string,
	limit: number,
	label: string,
	context: SetupContext,
	model?: { offset: number; totalBytes: number },
): Promise<{ bytes: number; sha256: string }> {
	const message = `Downloading ${label}…`;
	const offset = model?.offset ?? 0;
	context.progress({ message, receivedBytes: offset, totalBytes: model?.totalBytes });
	const deadline = AbortSignal.timeout(15 * 60_000);
	const signal = AbortSignal.any([deadline, context.signal]);
	try {
		const response = await fetchAsset(url, hosts, signal);
		const length = Number(response.headers.get("content-length"));
		if (!response.body || !response.ok || response.status !== 200 || length > limit) {
			await response.body?.cancel();
			throw new Error(`Unexpected or oversized response (HTTP ${response.status}).`);
		}
		const encoding = response.headers.get("content-encoding");
		const totalBytes =
			model?.totalBytes ??
			((!encoding || encoding === "identity") && Number.isSafeInteger(length) && length > 0 ? length : undefined);
		let bytes = 0;
		const report = () => context.progress({ message, receivedBytes: offset + bytes, totalBytes });
		if (!model && totalBytes !== undefined) report();
		let lastUpdate = performance.now();
		const hash = createHash("sha256");
		const meter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				bytes += chunk.length;
				if (bytes > limit) return callback(new Error("Download exceeded its size limit."));
				hash.update(chunk);
				const now = performance.now();
				if (now - lastUpdate >= 150) {
					lastUpdate = now;
					report();
				}
				callback(null, chunk);
			},
		});
		// DOM and Node types disagree on BYOB readers; fromWeb uses only the standard default reader.
		const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
		await pipeline(body, meter, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
		report();
		return { bytes, sha256: hash.digest("hex") };
	} catch (error) {
		context.signal.throwIfAborted();
		if (deadline.aborted) throw new Error(`Downloading ${label} timed out.`);
		throw new Error(`Could not download ${label}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function fetchAsset(url: string, hosts: readonly string[], signal: AbortSignal): Promise<Response> {
	let address = new URL(url);
	for (let redirects = 0; redirects <= 5; redirects++) {
		checkOnline();
		if (
			address.protocol !== "https:" ||
			address.port ||
			address.username ||
			address.password ||
			!hosts.includes(address.hostname)
		) {
			throw new Error("The download was redirected to a destination outside the speech asset hosts.");
		}
		const response = await fetch(address, { redirect: "manual", headers: { "accept-encoding": "identity" }, signal });
		if (response.status < 300 || response.status >= 400) return response;
		const location = response.headers.get("location");
		await response.body?.cancel();
		if (!location) throw new Error("The download redirect was missing its destination.");
		address = new URL(location, address);
	}
	throw new Error("The download exceeded its redirect limit.");
}

async function publishDirectory(
	staging: string,
	target: string,
	verifyExisting: () => Promise<unknown>,
	context: SetupContext,
): Promise<void> {
	if (await pathStat(target)) {
		await verifyExisting();
		return;
	}
	context.signal.throwIfAborted();
	try {
		await rename(staging, target);
	} catch (error) {
		// A concurrent setup only publishes a verified nonempty directory, which rename cannot replace.
		if (!(await pathStat(target))) throw error;
		await verifyExisting();
	}
}

function venvPython(env: string): string {
	return WINDOWS ? join(env, "Scripts", "python.exe") : join(env, "bin", "python");
}

function absolutePath(path: string): boolean {
	return isAbsolute(path) && (!WINDOWS || parse(path).root.length > 1);
}

function checkOnline(): void {
	if (isSpeechSetupOffline()) throw new Error("Speech setup needs downloads and is disabled by PI_OFFLINE.");
}

async function ensureDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 });
	if (!(await lstat(path)).isDirectory()) throw new Error(`The managed speech path is not a directory: ${path}`);
}

async function pathStat(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

async function removeStaging(path: string): Promise<void> {
	// Cleanup is best effort: antivirus or the OS can hold private files open temporarily.
	await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

// Python's stdlib supplies the ZIP decoder and CRC checks. Never use extract()/extractall() on archive paths.
const ARGOS_EXTRACTOR = String.raw`
import json
from pathlib import Path
import re
import shutil
import stat
import struct
import sys
import zipfile

MIB = 1024 * 1024
LIMITS = {
    "metadata.json": 64 * 1024,
    "sentencepiece.model": 16 * MIB,
    "model/model.bin": 256 * MIB,
    "model/config.json": 64 * 1024,
    **{f"model/{kind}_vocabulary.{suffix}": 16 * MIB
       for kind in ("shared", "source", "target") for suffix in ("txt", "json")},
}


def verify(directory, code, version):
    def unlinked(info):
        return not stat.S_ISLNK(info.st_mode) and not getattr(info, "st_file_attributes", 0) & 0x400

    def present(name):
        try:
            info = (directory / name).lstat()
        except FileNotFoundError:
            return False
        return unlinked(info) and stat.S_ISREG(info.st_mode) and 0 < info.st_size <= LIMITS[name]

    model = directory / "model"
    if (not directory.is_dir() or not model.is_dir()
            or not all(unlinked(path.lstat()) for path in (directory, model))
            or not all(present(name) for name in ("metadata.json", "sentencepiece.model", "model/model.bin"))):
        raise ValueError("missing or invalid metadata, SentencePiece tokenizer, or CTranslate2 model")
    def vocabulary(kind):
        return any(present(f"model/{kind}_vocabulary.{suffix}") for suffix in ("txt", "json"))
    if not (vocabulary("shared") or (vocabulary("source") and vocabulary("target"))):
        raise ValueError("missing CTranslate2 vocabulary")
    config = model / "config.json"
    if ((config.exists() or config.is_symlink()) and (not present("model/config.json")
            or not isinstance(json.loads(config.read_bytes()), dict))):
        raise ValueError("invalid CTranslate2 model configuration")
    metadata = json.loads((directory / "metadata.json").read_bytes())
    name = metadata["to_name"]
    if (metadata["from_code"] != "en" or metadata["to_code"].lower() != code
            or metadata.get("type", "translate") != "translate" or metadata["package_version"] != version
            or not isinstance(metadata.get("target_prefix", ""), str)
            or not name.strip() or re.search(r"[\\/\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]", name)):
        raise ValueError("metadata does not match the requested English-source translation pair and version")


def extract(file, directory):
    # Bound the central directory before ZipFile builds Python objects from it. These packs are ordinary single-disk ZIP files.
    with file.open("rb") as raw:
        raw.seek(-22, 2)
        end = raw.tell()
        magic, disk, cd_disk, entries_disk, entries, size, offset, comment = struct.unpack("<4s4H2IH", raw.read(22))
        if (magic != b"PK\x05\x06" or disk or cd_disk or comment or not 0 < entries == entries_disk <= 256
                or size > 128 * 1024 or offset + size != end):
            raise ValueError("invalid or oversized Argos ZIP directory")
        raw.seek(end - 20)
        if raw.read(4) == b"PK\x06\x07":
            raise ValueError("ZIP64 is not supported for Argos packages")
    with zipfile.ZipFile(file) as archive:
        selected = []
        seen = set()
        roots = set()
        total = 0
        for member in archive.infolist():
            name = member.orig_filename
            parts = name.removesuffix("/").split("/")
            kind = stat.S_IFMT(member.external_attr >> 16)
            expected_kind = stat.S_IFDIR if name.endswith("/") else stat.S_IFREG
            if (any(part in ("", ".", "..") for part in parts) or re.search(r"[\\:\x00-\x1f\x7f]", name)
                    or kind not in (0, expected_kind) or member.external_attr & 0x400
                    or name.rstrip("/").casefold() in seen):
                raise ValueError("unsafe or duplicate Argos ZIP member")
            seen.add(name.rstrip("/").casefold())
            total += member.file_size
            if total > 384 * MIB:
                raise ValueError("oversized expanded Argos ZIP")
            relative = "/".join(parts[1:])
            if relative not in LIMITS or name.endswith("/"):
                continue
            if (not 0 < member.file_size <= LIMITS[relative]
                    or member.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise ValueError("invalid size or compression for a required Argos model file")
            selected.append((member, relative))
            roots.add(parts[0])
        if len(roots) != 1:
            raise ValueError("Argos ZIP does not contain a single model directory")
        (directory / "model").mkdir(parents=True)
        for member, relative in selected:
            # Only the fixed filenames above reach the filesystem; ZIP paths never do.
            with archive.open(member) as source, (directory / relative).open("xb") as target:
                shutil.copyfileobj(source, target, length=256 * 1024)


try:
    path, code, version, archive = sys.argv[1:]
    directory = Path(path)
    if archive:
        extract(Path(archive), directory)
    verify(directory, code, version)
except (ValueError, AttributeError, TypeError, KeyError, RuntimeError, zipfile.BadZipFile, OSError) as error:
    sys.exit(str(error))
`;
