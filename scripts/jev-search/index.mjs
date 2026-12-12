import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const maxFile = 512 * 1024;
const extensions =
	/\.(?:[cm]?[jt]sx?|pyi?|java|kt|kts|scala|c|cc|cpp|cxx|h|hh|hpp|go|rs|cs|rb|swift|m|mm|f|f90|zig|sh)(?:\.src)?$/i;
const excluded =
	/(?:^|\/)(?:\.[^/]+|node_modules|vendor|vendored|third_party|third-party|dist|build|target|generated|coverage|__pycache__)(?:\/|$)/i;
const gitOptions = { windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } };

export function terms(text) {
	return (text.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []).flatMap((word) => {
		const whole = word.toLowerCase();
		const parts = word
			.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.toLowerCase()
			.split(/[ _]+/)
			.filter(Boolean);
		return parts.length === 1 && parts[0] === whole ? parts : [whole, ...parts];
	});
}

export function clip(text, bytes) {
	if (text.length <= bytes / 3) return text;
	const buffer = Buffer.from(text);
	if (buffer.length <= bytes) return text;
	let end = bytes - 3;
	while ((buffer[end] & 192) === 128) end--;
	return `${buffer.toString("utf8", 0, end)}…`;
}

async function* files(repo, revision) {
	const child = spawn("git", ["ls-tree", "--full-tree", "-rlz", revision], {
		...gitOptions,
		cwd: repo,
		stdio: ["ignore", "pipe", "inherit"],
	});
	const finished = new Promise((done) => {
		child.on("error", () => done(false));
		child.on("close", (code) => done(code === 0));
	});
	let partial = "";
	child.stdout.setEncoding("utf8");
	try {
		for await (const chunk of child.stdout) {
			const records = (partial + chunk).split("\0");
			partial = records.pop();
			for (const record of records) {
				const match = /^(100644|100755) blob ([a-f\d]+)\s+(\d+)\t([^\x00-\x1f\x7f]+)$/u.exec(record);
				if (!match) continue;
				const [, , oid, bytes, path] = match;
				if (+bytes <= maxFile && extensions.test(path) && !excluded.test(path) && !path.includes("\ufffd"))
					yield { path, oid, bytes: +bytes };
			}
		}
		if (!(await finished)) throw new Error("Cannot list the Git snapshot");
	} finally {
		child.kill();
	}
}

export function readBlobs(repo, entries) {
	const input = `${entries.map((entry) => entry.oid).join("\n")}\n`;
	const stdout = execFileSync("git", ["cat-file", "--batch"], {
		...gitOptions,
		cwd: repo,
		input,
		maxBuffer: entries.reduce((bytes, entry) => bytes + entry.bytes + 128, 1024),
	});
	let offset = 0;
	return entries.map(({ oid, bytes }) => {
		const next = stdout.indexOf(10, offset);
		if (next < 0 || stdout.toString("ascii", offset, next) !== `${oid} blob ${bytes}`)
			throw new Error("Indexed Git object unavailable");
		offset = next + bytes + 2;
		return stdout.subarray(next + 1, offset - 1);
	});
}

export async function buildIndex(root, index) {
	const repo = realpathSync(root);
	const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
		...gitOptions,
		cwd: repo,
		encoding: "utf8",
	}).trim();
	closeSync(openSync(index, "wx", 0o600));
	const started = performance.now();
	const db = new DatabaseSync(index);
	let complete = false;
	try {
		db.exec(`PRAGMA cache_size=-8192; BEGIN;
			CREATE TABLE snapshot (repo TEXT, revision TEXT, files INTEGER, chunks INTEGER, bytes INTEGER);
			CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT UNIQUE, oid TEXT, bytes INTEGER);
			CREATE TABLE spans (id INTEGER PRIMARY KEY, file INTEGER, start INTEGER, end INTEGER);
			CREATE VIRTUAL TABLE chunks USING fts5(body, name, tokenize='porter unicode61', content='');`);
		const putFile = db.prepare("INSERT INTO files VALUES (?, ?, ?, ?)");
		const putSpan = db.prepare("INSERT INTO spans VALUES (?, ?, ?, ?)");
		const putTerms = db.prepare("INSERT INTO chunks(rowid, body, name) VALUES (?, ?, ?)");
		let fileCount = 0;
		let spanCount = 0;
		let sourceBytes = 0;
		let batch = [];
		let batchBytes = 0;
		const store = () => {
			const blobs = readBlobs(repo, batch);
			for (const [index, entry] of batch.entries()) {
				const blob = blobs[index];
				if (blob.includes(0)) continue;
				const text = blob.toString("utf8");
				if (text.includes("\ufffd")) continue;
				putFile.run(++fileCount, entry.path, entry.oid, entry.bytes);
				sourceBytes += blob.length;
				const lines = text.split(/\r?\n/);
				if (lines.at(-1) === "") lines.pop();
				const words = lines.map((line) => terms(clip(line, 144)).join(" "));
				const name = terms(entry.path.split("/").at(-1)).join(" ");
				for (let start = 0; start < words.length; start += 12) {
					const end = Math.min(start + 16, words.length);
					const body = words.slice(start, end).join(" ").trim();
					if (body) {
						putSpan.run(++spanCount, fileCount, start + 1, end);
						putTerms.run(spanCount, body, name);
					}
					if (end === words.length) break;
				}
			}
			batch = [];
			batchBytes = 0;
		};
		for await (const entry of files(repo, revision)) {
			batch.push(entry);
			batchBytes += entry.bytes;
			if (batch.length >= 128 || batchBytes >= 2 * 1024 * 1024) store();
		}
		if (batch.length) store();
		db.prepare("INSERT INTO snapshot VALUES (?, ?, ?, ?, ?)").run(repo, revision, fileCount, spanCount, sourceBytes);
		db.exec("COMMIT");
		complete = true;
		return {
			index: resolve(index),
			revision,
			files: fileCount,
			windows: spanCount,
			sourceBytes,
			indexBytes: statSync(index).size,
			nodePeakRssKiB: process.resourceUsage().maxRSS,
			elapsedMs: Math.round(performance.now() - started),
		};
	} finally {
		db.close();
		if (!complete) unlinkSync(index);
	}
}
