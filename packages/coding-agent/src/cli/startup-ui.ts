import {
	type Component,
	ProcessTerminal,
	setCapabilityOverrides,
	setKeybindings,
	Text,
	type TUI,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { existsSync } from "fs";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getAgentDir, getSettingsPath, PACKAGE_NAME } from "../config.ts";
import { areExperimentalFeaturesEnabled } from "../core/experimental.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { DefaultPackageManager, type ResolvedResource } from "../core/package-manager.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { CustomEditor } from "../modes/interactive/components/custom-editor.ts";
import { ExtensionInputComponent } from "../modes/interactive/components/extension-input.ts";
import { ExtensionSelectorComponent } from "../modes/interactive/components/extension-selector.ts";
import {
	FirstTimeSetupComponent,
	type FirstTimeSetupResult,
} from "../modes/interactive/components/first-time-setup.ts";
import { SYSTEM_THEME_NAME } from "../modes/interactive/theme/system-theme.ts";
import {
	getEditorTheme,
	getTerminalTheme,
	initTheme,
	loadThemeFromPath,
	markTerminalColorsPending,
	resolveThemeSetting,
	setRegisteredThemes,
	setTerminalColors,
	setTheme,
	type Theme,
	theme,
} from "../modes/interactive/theme/theme.ts";
import { requestTerminalColors } from "../modes/interactive/theme/theme-controller.ts";

const OFFICIAL_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const OFFICIAL_APP_NAME = "pi";
const OFFICIAL_CONFIG_DIR_NAME = ".pi";

interface DistributionMetadata {
	packageName: string;
	appName: string;
	configDirName: string;
}

function isOfficialDistribution({ packageName, appName, configDirName }: DistributionMetadata): boolean {
	return (
		packageName === OFFICIAL_PACKAGE_NAME &&
		appName === OFFICIAL_APP_NAME &&
		configDirName === OFFICIAL_CONFIG_DIR_NAME
	);
}

function loadThemes(resources: ResolvedResource[]): Theme[] {
	const themes: Theme[] = [];
	const seen = new Set<string>();
	for (const resource of resources) {
		if (!resource.enabled) continue;
		try {
			const loadedTheme = loadThemeFromPath(resource.path);
			if (loadedTheme.name) {
				if (seen.has(loadedTheme.name)) continue;
				seen.add(loadedTheme.name);
			}
			themes.push(loadedTheme);
		} catch {
			// Startup prompts should not fail because a theme is broken. The normal
			// resource loader reports theme diagnostics later in startup.
		}
	}
	return themes;
}

async function loadStartupThemes(settingsManager: SettingsManager): Promise<Theme[]> {
	const globalSettingsManager = SettingsManager.inMemory(settingsManager.getGlobalSettings(), {
		projectTrusted: false,
	});
	const packageManager = new DefaultPackageManager({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: globalSettingsManager,
	});
	const resolvedPaths = await packageManager.resolve(async () => "skip");
	return loadThemes(resolvedPaths.themes);
}

/** An editable draft displayed while the CLI prepares the interactive runtime. */
export class StartupEditor {
	readonly terminal = new ProcessTerminal();
	readonly ui: TUI;
	private readonly editor: CustomEditor;
	private readonly status: Text;
	private readonly settingsManager: SettingsManager;
	private readonly keybindings: KeybindingsManager;
	private active = false;
	private lastClear = 0;

	constructor(settingsManager: SettingsManager) {
		this.settingsManager = settingsManager;
		this.keybindings = KeybindingsManager.create();
		initTheme(settingsManager.getTheme());
		this.ui = new TuiMainScreen(this.terminal, settingsManager.getShowHardwareCursor(), getAgentDir());
		this.status = new Text("", 1, 0);
		this.editor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: settingsManager.getEditorPaddingX(),
		});
		this.editor.disableSubmit = true;
		this.editor.onAction("app.clear", () => {
			const now = Date.now();
			if (now - this.lastClear < 500) this.exit();
			this.lastClear = now;
			this.editor.setText("");
		});
		this.editor.onCtrlD = () => this.exit();
	}

	start(): void {
		if (this.active) return;
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		setKeybindings(this.keybindings);
		this.restoreEditor();
		this.active = true;
		this.ui.start();
	}

	stop(): void {
		if (!this.active) return;
		this.active = false;
		try {
			this.ui.clear();
			this.ui.renderNow();
		} finally {
			this.ui.stop();
		}
	}

	/** Tear down the preview without interrupting the terminal's input stream. */
	handoff<T>(replaceRenderer: () => T): T {
		return this.terminal.handoff(() => {
			this.stop();
			return replaceRenderer();
		});
	}

	/** Leave the draft intact while a startup dialog owns focus. Keep stdin attached to retain paste framing. */
	showDialog(component: Component): void {
		this.ui.clear();
		this.ui.addChild(component);
		this.ui.setFocus(component);
		this.ui.renderNow();
	}

	restoreEditor(): void {
		this.status.setText(theme.fg("muted", "Startup is still in progress"));
		this.ui.clear();
		this.ui.addChild(this.status);
		this.ui.addChild(this.editor);
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	getDraft(): { text: string; cursor?: { line: number; col: number } } {
		const text = this.editor.getExpandedText();
		// The visible cursor is in folded text if the editor collapsed a large paste.
		return text === this.editor.getText() ? { text, cursor: this.editor.getCursor() } : { text };
	}

	private exit(): never {
		this.stop();
		process.exit(0);
	}
}

export async function createStartupTui(settingsManager: SettingsManager): Promise<TUI> {
	setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
	setRegisteredThemes(await loadStartupThemes(settingsManager));
	// The system theme starts in grayscale until the terminal reports its colors.
	markTerminalColorsPending();
	initTheme(resolveThemeSetting(settingsManager.getThemeSetting(), getTerminalTheme()) ?? SYSTEM_THEME_NAME);
	setKeybindings(KeybindingsManager.create());
	const ui: TUI = new TuiMainScreen(new ProcessTerminal(), settingsManager.getShowHardwareCursor(), getAgentDir());
	ui.setClearOnShrink(settingsManager.getClearOnShrink());
	return ui;
}

export function startStartupTui(ui: TUI, settingsManager: SettingsManager): void {
	ui.start();
	const themeSetting = settingsManager.getThemeSetting();
	queryStartupTerminalColors(ui, () => {
		setTheme(resolveThemeSetting(themeSetting, getTerminalTheme()) ?? SYSTEM_THEME_NAME);
	});
}

/**
 * Query the terminal's colors without waiting for them. When they arrive, including after the timeout,
 * record them for the system theme and "" (terminal default) tokens, run `onColors`, and re-render.
 */
function queryStartupTerminalColors(ui: TUI, onColors: () => void): void {
	void requestTerminalColors(ui, (colors) => {
		setTerminalColors(colors);
		onColors();
		ui.invalidate();
		ui.requestRender();
	});
}

async function clearStartupTui(ui: TUI): Promise<void> {
	ui.clear();
	ui.requestRender();
	await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * First-time setup runs when all of these hold:
 * - this is the official Pi distribution (not a fork/rebrand)
 * - experimental features are enabled (PI_EXPERIMENTAL=1)
 * - the default agent directory is used (no custom agent dir override)
 * - setup was not completed before (settings.json does not exist)
 */
export function shouldRunFirstTimeSetup(settingsPath: string = getSettingsPath()): boolean {
	if (
		!isOfficialDistribution({
			packageName: PACKAGE_NAME,
			appName: APP_NAME,
			configDirName: CONFIG_DIR_NAME,
		})
	) {
		return false;
	}
	if (!areExperimentalFeaturesEnabled()) {
		return false;
	}
	if (process.env[ENV_AGENT_DIR]) {
		return false;
	}
	return !existsSync(settingsPath);
}

async function showStartupDialog<T>(
	settingsManager: SettingsManager,
	startupEditor: StartupEditor | undefined,
	create: (ui: TUI, finish: (result: T | undefined) => void) => Component & { dispose(): void },
): Promise<T | undefined> {
	const ui = startupEditor?.ui ?? (await createStartupTui(settingsManager));
	return new Promise((resolve) => {
		let settled = false;
		const finish = async (result: T | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			component.dispose();
			if (startupEditor) {
				startupEditor.restoreEditor();
			} else {
				await clearStartupTui(ui);
				ui.stop();
			}
			resolve(result);
		};

		const component = create(ui, (result) => void finish(result));
		if (startupEditor) {
			startupEditor.showDialog(component);
		} else {
			ui.addChild(component);
			ui.setFocus(component);
			startStartupTui(ui, settingsManager);
		}
	});
}

export function showStartupSelector<T>(
	settingsManager: SettingsManager,
	title: string,
	options: Array<{ label: string; value: T }>,
	startupEditor?: StartupEditor,
): Promise<T | undefined> {
	return showStartupDialog<T>(
		settingsManager,
		startupEditor,
		(ui, finish) =>
			new ExtensionSelectorComponent(
				title,
				options.map((option) => option.label),
				(option) => finish(options.find((entry) => entry.label === option)?.value),
				() => finish(undefined),
				{ tui: ui },
			),
	);
}

/** Show the first-time setup dialog and persist the result */
export async function showFirstTimeSetup(settingsManager: SettingsManager): Promise<void> {
	const ui = await createStartupTui(settingsManager);
	return new Promise((resolve) => {
		let settled = false;
		const finish = async (result: FirstTimeSetupResult | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			if (result) {
				settingsManager.setTheme(result.theme);
				settingsManager.setEnableAnalytics(result.shareAnalytics);
				await settingsManager.flush();
			}
			await clearStartupTui(ui);
			ui.stop();
			resolve();
		};

		ui.start();
		let previewTheme = SYSTEM_THEME_NAME;
		setTheme(previewTheme);
		const component = new FirstTimeSetupComponent({
			onThemePreview: (themeName) => {
				previewTheme = themeName;
				setTheme(themeName);
				ui.requestRender();
			},
			onSubmit: (result) => void finish(result),
			onCancel: () => void finish(undefined),
		});
		ui.addChild(component);
		ui.setFocus(component);
		ui.requestRender();
		// The terminal's colors regenerate the system theme; re-rendering rebuilds the dialog with it.
		queryStartupTerminalColors(ui, () => setTheme(previewTheme));
	});
}

export function showStartupInput(
	settingsManager: SettingsManager,
	title: string,
	placeholder?: string,
	startupEditor?: StartupEditor,
): Promise<string | undefined> {
	return showStartupDialog<string>(
		settingsManager,
		startupEditor,
		(ui, finish) => new ExtensionInputComponent(title, placeholder, finish, () => finish(undefined), { tui: ui }),
	);
}
