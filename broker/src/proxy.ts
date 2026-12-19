// Resolve the daemon's proxy before OMP opens credentials or starts model discovery.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { installGlobalProxyFetch } from "@oh-my-pi/pi-ai/utils/proxy";
import { BrokerConfigError } from "./config.ts";

/** Configure only the broker process. Bun reads these settings for bare fetch and OMP reads them for sockets. */
export function configureBrokerProxy(): void {
	applyProxySettings(Bun.env, readInternetSettings);
	// Token refresh, usage, resets and discovery can run outside the inference transport.
	installGlobalProxyFetch();
}

function readInternetSettings(): string {
	if (process.platform !== "win32") return "";
	try {
		return execFileSync(
			join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"),
			["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
			{ encoding: "utf8", windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
		);
	} catch {
		console.error("credne-broker: Could not read Windows proxy settings. Set HTTPS_PROXY or PI_PROXY explicitly.");
		return "";
	}
}

/** Prefer the launch environment and use the browser settings only when no general proxy was supplied. */
export function applyProxySettings(env: NodeJS.ProcessEnv, readSettings: () => string): void {
	const bypass = (env.NO_PROXY || env.no_proxy || "").split(/[,\s]+/);
	const http = env.HTTP_PROXY || env.http_proxy;
	const https = env.HTTPS_PROXY || env.https_proxy;
	const all = env.ALL_PROXY || env.all_proxy;
	if (!env.PI_PROXY && !http && !https && !all) {
		applyBrowserProxy(env, readSettings(), bypass);
	} else if (http && !https && !all) {
		// Match the harness HTTP dispatcher when the shell sets only HTTP_PROXY.
		env.HTTPS_PROXY = http;
	}
	// Bun applies its own environment proxy even when OMP omits init.proxy. Never proxy authenticated IPC.
	bypass.push("localhost", "127.0.0.1", "::1");
	const rules = [...new Set(bypass.filter(Boolean).map((rule) => rule.replace(/^\*\./, ".")))].join(",");
	env.NO_PROXY = rules;
	if (env.no_proxy !== undefined) env.no_proxy = rules;
}

function applyBrowserProxy(env: NodeJS.ProcessEnv, settings: string, bypass: string[]): void {
	const enabled = /^\s*ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(settings);
	const server = settings.match(/^\s*ProxyServer\s+REG_SZ[ \t]+(.+)$/im)?.[1].trim();
	if (!enabled || !server) return;
	const entries = server.split(";").map((entry) => entry.trim());
	const shared = entries.find((entry) => entry && !entry.includes("="));
	for (const scheme of ["http", "https"]) {
		const value =
			entries
				.find((entry) => entry.toLowerCase().startsWith(`${scheme}=`))
				?.slice(scheme.length + 1)
				.trim() ?? shared;
		if (!value) continue;
		const url = URL.parse(value.includes("://") ? value : `http://${value}`);
		if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
			throw new BrokerConfigError("Invalid Windows proxy. Set an HTTP or HTTPS proxy in HTTPS_PROXY.");
		env[`${scheme.toUpperCase()}_PROXY`] = url.href;
	}
	const exceptions = settings.match(/^\s*ProxyOverride\s+REG_SZ[ \t]+(.+)$/im)?.[1];
	for (const rule of exceptions?.split(";") ?? []) {
		const host = rule.trim();
		if (host && !host.startsWith("<")) bypass.push(host);
	}
}
