import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export function execNpmSync(args, options = {}) {
	if (process.platform !== "win32") return execFileSync("npm", args, options);
	const npmCli = process.env.npm_execpath || join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	if (!existsSync(npmCli)) throw new Error(`Cannot locate the npm CLI at ${npmCli}. Run this command through npm.`);
	return execFileSync(process.execPath, [npmCli, ...args], options);
}
