// Credne owns the agent loop. Only the task's Bash commands cross the Harbor boundary.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createBashToolDefinition, type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

type Reply = { id: number; stdout: string; stderr: string; exitCode: number } | { id: number; error: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export default function terminal(pi: ExtensionAPI) {
	const { TB_PROVIDER: provider, TB_MODEL: model, TB_CWD: cwd, TB_PROMPT: promptFile } = process.env;
	const send = process.send?.bind(process);
	if (!send || !provider?.startsWith("acct:codex-") || !model || !cwd || !promptFile) process.exit(94);
	const template = readFileSync(promptFile, "utf8");
	const expected =
		process.env.TB_VARIANT === "greppi"
			? "c13cffa312cfecbcbf1bffc75977ebac96b32cadb13332533b0b9d3517790c2e"
			: "f131d63345a83fc35c5ccfda95a064c2aeb5007139b78040d6aca793f7211129";
	if (digest(template) !== expected) {
		console.error("The prompt does not match the selected benchmark variant.");
		process.exit(93);
	}
	const systemPrompt = template.replace("<cwd>\n/app\n</cwd>", () => `<cwd>\n${cwd}\n</cwd>`);
	let next = 0;
	const pending = new Map<number, (reply: Reply) => void>();
	process.on("message", (reply: Reply) => pending.get(reply.id)?.(reply));
	process.on("disconnect", () => process.exit(97));
	pi.on("session_shutdown", () => {
		process.channel?.unref();
	});
	pi.registerTool(
		createBashToolDefinition(cwd, {
			exposeSessionEnvironment: false,
			onGreppiResult({ model, stopReason, usage, answers }) {
				const filter = answers.filter;
				send({
					type: "classifier",
					filterProbability: filter?.type === "bool" ? filter.probability : undefined,
					model,
					stop: stopReason,
					input: usage?.input,
					output: usage?.output,
					cost: usage?.cost?.total,
				});
			},
			operations: {
				exec(command, _, { onData, signal, timeout }) {
					return new Promise((resolve, reject) => {
						const id = ++next;
						const cancel = () => {
							pending.delete(id);
							reject(new Error("aborted"));
						};
						if (signal?.aborted) return cancel();
						signal?.addEventListener("abort", cancel, { once: true });
						pending.set(id, (reply) => {
							pending.delete(id);
							signal?.removeEventListener("abort", cancel);
							if ("error" in reply) return reject(new Error(reply.error));
							if (reply.stdout) onData(Buffer.from(reply.stdout));
							if (reply.stderr) onData(Buffer.from(reply.stderr));
							resolve({ exitCode: reply.exitCode });
						});
						if (command.startsWith("greppi() {")) {
							const body = command.slice(command.indexOf("\n") + 1);
							const calls = [...body.matchAll(/(?:^|[;&|(\n])\s*greppi(?=\s|$)(\s+--e(?=\s|$))?/g)];
							if (calls.length) {
								send({
									type: "greppi-raw",
									calls: calls.length,
									explicitExact: calls.filter((call) => call[1]).length,
								});
							}
						}
						send({ type: "exec", command, timeout, id });
					});
				},
			},
		}),
	);
	pi.on("session_start", (_, ctx) => {
		pi.setActiveTools(["bash"]);
		if (ctx.model?.provider !== provider || ctx.model.id !== model || ctx.thinkingLevel !== "max") process.exit(95);
	});
	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.cwd = cwd;
		return { systemPrompt };
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		const req = payload as {
			modelId: string;
			options: { reasoning?: string };
			context: { systemPrompt?: string[]; tools?: { name: string }[] };
		};
		const tools = req.context.tools ?? [];
		if (
			req.modelId !== model ||
			req.options.reasoning !== "max" ||
			ctx.model?.provider !== provider ||
			tools.length !== 1 ||
			tools[0].name !== "bash"
		)
			process.exit(96);
		const system = (req.context.systemPrompt ?? []).join("\n\n");
		if (system !== systemPrompt) {
			console.error("The outgoing prompt differs from the selected template. Stopping before inference.");
			process.exit(93);
		}
		send({
			type: "request",
			model,
			effort: req.options.reasoning,
			systemHash: digest(system),
			systemBytes: Buffer.byteLength(system),
			toolHash: digest(JSON.stringify(tools)),
		});
	});
	pi.on("after_provider_response", ({ status, headers }) => {
		const pinned = [provider.slice(5), provider.slice(5) + ".json"].some(
			(id) => headers["x-credne-account"] === Buffer.from(id).toString("base64url"),
		);
		send({ type: "response", status, pinned });
		if (status === 200 && !pinned) {
			console.error("The broker did not confirm the selected subscription.");
			process.exit(98);
		}
	});
	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		const { input, output, cacheRead, cacheWrite, reasoning } = message.usage;
		send({
			type: "assistant",
			model: message.model,
			stop: message.stopReason,
			input,
			output,
			cacheRead,
			cacheWrite,
			reasoning,
		});
	});
	// Count direct searches before execution. A miss or a pipeline can produce no Greppi footer.
	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		const command = event.input.command.trimStart();
		const search = /^(greppi|grep|rg)(?=\s|$)/.exec(command);
		if (search) {
			send({
				type: "search",
				tool: search[1],
				question: /^greppi\s+--question(?:\s|$)/.test(command),
				explicitExact: /^greppi\s+--e(?:\s|$)/.test(command),
				fileListing: /^rg\s+--files(?:\s|$)/.test(command),
			});
		}
	});
	pi.on("tool_result", (ev) => {
		const bytes = ev.content.reduce(
			(sum, part) => sum + (part.type === "text" ? Buffer.byteLength(part.text) : 0),
			0,
		);
		const greppi = ev.content.some((part) => part.type === "text" && part.text.includes("[Greppi:"));
		send({ type: "tool", bytes, failed: ev.isError, greppi });
	});
}
