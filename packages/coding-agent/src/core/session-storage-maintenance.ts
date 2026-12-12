import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getSessionStorageScriptPath } from "../config.ts";
import { canonicalizePath, isPathWithin } from "../utils/paths.ts";

const FIRST_PASS_DELAY_MS = 30_000;
const PASS_INTERVAL_MS = 15 * 60_000;
const WINDOWS_DELETE_ON_CLOSE = 0x0040;

export interface SessionStoragePin {
	agentDir: string;
	release(): void;
}

/** Protect a managed main session until its owner releases it or exits. */
export function pinSessionStorage(agentDir: string, sessionFile: string | undefined): SessionStoragePin | undefined {
	if (process.platform !== "win32" || !sessionFile || !isAbsolute(agentDir)) return;
	if (resolve(agentDir).startsWith("\\\\") || resolve(sessionFile).startsWith("\\\\")) return;
	const root = canonicalizePath(agentDir);
	const file = canonicalizePath(join(canonicalizePath(dirname(sessionFile)), basename(sessionFile)));
	if (root.startsWith("\\\\") || !file.toLowerCase().endsWith(".jsonl") || !isPathWithin(join(root, "sessions"), file))
		return;

	const pins = join(root, "session-storage-active");
	const pin = join(pins, `${process.pid}-${randomUUID()}.json`);
	const staging = `${pin}.tmp`;
	let handle: number;
	try {
		mkdirSync(pins, { recursive: true, mode: 0o700 });
		if (!lstatSync(pins).isDirectory()) return;
		handle = openSync(
			staging,
			constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | WINDOWS_DELETE_ON_CLOSE,
			0o600,
		);
	} catch {
		return;
	}
	try {
		writeFileSync(handle, JSON.stringify({ pid: process.pid, sessionFile: file }));
		renameSync(staging, pin);
	} catch {
		closeSync(handle);
		return;
	}
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		try {
			ftruncateSync(handle, 0);
		} catch {
			// A pin is advisory; the OS still releases its handle on close.
		} finally {
			closeSync(handle);
		}
	};
	return { agentDir: root, release };
}

/** Schedule bounded background passes independently of session switches. */
export function scheduleSessionStorage(agentDir: string): () => void {
	let stopped = false;
	const tick = async () => {
		try {
			await runStoragePass(agentDir);
		} catch {
			return;
		} finally {
			if (!stopped) timer = setTimeout(tick, PASS_INTERVAL_MS).unref();
		}
	};
	let timer = setTimeout(tick, FIRST_PASS_DELAY_MS).unref();
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}

async function runStoragePass(agentDir: string): Promise<void> {
	const systemRoot = process.env.SystemRoot;
	if (!systemRoot || !isAbsolute(systemRoot)) return;
	const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const child = spawn(
		executable,
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"RemoteSigned",
			"-File",
			getSessionStorageScriptPath(),
			"-AgentDir",
			agentDir,
		],
		{ cwd: dirname(executable), stdio: "ignore", windowsHide: true },
	);
	child.unref();
	return new Promise((done) => {
		child.once("error", () => done());
		child.once("exit", () => done());
	});
}
