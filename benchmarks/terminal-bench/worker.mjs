// Start this checkout's Credne with subscription access on the host. Harbor receives only Bash calls and receipts.
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const bundle = join(import.meta.dirname, "..", "..", "credne", "dist", "bundle");
const cli = join(bundle, "cli.js");
const build = createHash("sha256")
	.update(readFileSync(join(bundle, "cli-runtime.js")))
	.digest("hex");
const cwd = mkdtempSync(join(tmpdir(), "credne-harbor-"));
process.on("exit", () => {
	try {
		rmdirSync(cwd);
	} catch {
		// Leave nonempty working directories intact.
	}
});

const base = [
	"--no-extensions",
	"-e",
	"builtin:accounts",
	"--no-mcp",
	"--no-skills",
	"--no-context-files",
	"--no-prompt-templates",
	"--no-session",
	"--no-themes",
];

function subscription(model, requested) {
	const listing = execFileSync(process.execPath, [cli, ...base, "--list-models", model], {
		cwd,
		windowsHide: true,
		encoding: "utf8",
		timeout: 45_000,
	});
	const matches = listing
		.split(/\r?\n/)
		.map((row) => row.trim().split(/\s+/))
		.filter(([id, name]) => id.startsWith("acct:codex-") && name === model && (!requested || id === requested));
	if (matches.length !== 1) {
		throw new Error(
			`Expected one enabled ChatGPT subscription serving ${model}. Found ${matches.length}. Check /accounts and /model in Credne. To select a subscription set TB_PROVIDER.`,
		);
	}
	return matches[0][0];
}

if (process.argv[2] === "--check") {
	const provider = subscription(process.argv[3], process.argv[4]);
	console.log(build, provider);
} else {
	const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const [line] = await once(input, "line");
	const config = JSON.parse(line);
	if (build !== config.build) throw new Error("Credne changed after the job started");
	if (!["baseline", "greppi"].includes(config.variant)) throw new Error("Unexpected prompt variant");
	const provider = config.provider;
	const child = fork(
		cli,
		[
			...base,
			"--no-builtin-tools",
			"-e",
			join(import.meta.dirname, "terminal.ts"),
			"--provider",
			provider,
			"--model",
			config.model,
			"--thinking",
			"max",
			"--mode",
			"json",
			"--print",
			"--",
			config.instruction,
		],
		{
			cwd,
			windowsHide: true,
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			env: {
				...process.env,
				PI_SKIP_VERSION_CHECK: "1",
				TB_PROVIDER: provider,
				TB_MODEL: config.model,
				TB_CWD: config.cwd,
				TB_PROMPT: join(import.meta.dirname, config.variant + ".txt"),
				TB_VARIANT: config.variant,
			},
		},
	);
	child.on("message", (message) => process.stdout.write(JSON.stringify(message) + "\n"));
	child.stderr.on("data", (chunk) => process.stderr.write(chunk.toString().replaceAll(provider, "[subscription]")));
	input.on("line", (line) => child.send(JSON.parse(line)));
	process.stdin.once("end", () => {
		if (child.exitCode === null) child.kill();
	});
	child.once("exit", (code) => {
		process.exitCode = code ?? 1;
		input.close();
		process.stdin.destroy();
	});
}
