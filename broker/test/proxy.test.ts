// Browser proxy discovery and environment precedence for the shared daemon.
import { expect, test } from "bun:test";
import { applyProxySettings } from "../src/proxy.ts";

const browser = [
	"    ProxyEnable    REG_DWORD    0x1",
	"    ProxyServer    REG_SZ    127.0.0.1:10809",
	"    ProxyOverride    REG_SZ    *.local;other.test:9000;<local>",
].join("\r\n");

test("a manual browser proxy covers both protocols and keeps bypass rules and IPC direct", () => {
	const env: NodeJS.ProcessEnv = { no_proxy: "one.test, two.test" };
	applyProxySettings(env, () => browser);
	expect(env.HTTP_PROXY).toBe("http://127.0.0.1:10809/");
	expect(env.HTTPS_PROXY).toBe(env.HTTP_PROXY);
	expect(env.NO_PROXY).toBe("one.test,two.test,.local,other.test:9000,localhost,127.0.0.1,::1");
	expect(env.no_proxy).toBe(env.NO_PROXY);
});

test("independent Windows browser settings use the proxy protocol, not the destination protocol", () => {
	const env: NodeJS.ProcessEnv = {};
	applyProxySettings(env, () =>
		browser.replace("127.0.0.1:10809", "http=https://proxy.test:8989;https=proxy.test:8080"),
	);
	expect(env.HTTP_PROXY).toBe("https://proxy.test:8989/");
	expect(env.HTTPS_PROXY).toBe("http://proxy.test:8080/");
});

test("disabled browser settings do not enable a saved proxy or its exceptions", () => {
	const env: NodeJS.ProcessEnv = {};
	applyProxySettings(env, () => browser.replace("0x1", "0x0"));
	expect(env).toEqual({ NO_PROXY: "localhost,127.0.0.1,::1" });
});

test("explicit environment settings win, with HTTP as the HTTPS fallback only when no general proxy exists", () => {
	const read = () => {
		throw new Error("Unexpected browser lookup");
	};
	for (const key of ["PI_PROXY", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
		const env: NodeJS.ProcessEnv = { [key]: "http://env.test", NO_PROXY: "*" };
		applyProxySettings(env, read);
		expect(env[key]).toBe("http://env.test");
		expect(env.NO_PROXY).toContain("*");
	}
	const http: NodeJS.ProcessEnv = { http_proxy: "http://shell.test" };
	applyProxySettings(http, read);
	expect(http.HTTPS_PROXY).toBe(http.http_proxy);
	const both: NodeJS.ProcessEnv = { HTTP_PROXY: "http://http.test", ALL_PROXY: "http://other.test" };
	applyProxySettings(both, read);
	expect(both.HTTPS_PROXY).toBeUndefined();
});
