import { APP_TITLE } from "../../../config.ts";
import { theme } from "../theme/theme.ts";

export const CREDNE_LOGO = [" .-o.", "(  (x", " '-o'"] as const;

export function credneBanner(version: string): string {
	const [top, middle, bottom] = CREDNE_LOGO.map((line) => theme.fg("accent", line));
	return `${top}\n${middle}  ${theme.bold(APP_TITLE)} ${theme.fg("dim", `v${version}`)}\n${bottom}`;
}
