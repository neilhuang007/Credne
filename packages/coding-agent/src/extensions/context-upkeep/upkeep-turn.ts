// Limits the automatic runs of context files upkeep to one a day per project, across the processes that share a
// session directory. A run the user asks for is not limited, and counts as the day's run.
//
// After Claude Code's consolidation lock for its background memory pass: one file whose modification time is the
// time of the latest run and whose body names the process that took the turn.
import { readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A project's turn to run upkeep. */
export interface UpkeepTurn {
	/** When the run before this one started, in milliseconds since the epoch; 0 when there was none. */
	previousRunAt: number;
	/** Gives the turn back after a run that did not finish, so that the next attempt takes it again. */
	giveBack(): Promise<void>;
}

/**
 * Takes the day's turn to run upkeep for the project whose sessions are in `sessionDir`. Undefined when a run
 * started within the last 24 hours, or when another process took the turn at the same moment.
 */
export async function takeUpkeepTurn(sessionDir: string): Promise<UpkeepTurn | undefined> {
	const file = join(sessionDir, turnFileName);
	const previousRunAt = await lastRunAt(file);
	if (Date.now() - previousRunAt < minIntervalMs) return undefined;
	return claim(file, previousRunAt);
}

/**
 * Takes the turn for a run the user asked for, whatever the time of the run before it. Undefined when another
 * process took the turn at the same moment.
 */
export async function takeUpkeepTurnNow(sessionDir: string): Promise<UpkeepTurn | undefined> {
	const file = join(sessionDir, turnFileName);
	return claim(file, await lastRunAt(file));
}

const turnFileName = ".context-upkeep-turn";

// Claude Code's interval between two background memory passes.
const minIntervalMs = 24 * 60 * 60 * 1000;

/** When the latest run started, from the turn file's modification time; 0 when there was none. */
function lastRunAt(file: string): Promise<number> {
	return stat(file).then(
		(stats) => stats.mtimeMs,
		() => 0,
	);
}

async function claim(file: string, previousRunAt: number): Promise<UpkeepTurn | undefined> {
	const holder = String(process.pid);
	await writeFile(file, holder);
	// Two processes can both get here. The one whose write came last holds the turn.
	if ((await readFile(file, "utf8")) !== holder) return undefined;
	return { previousRunAt, giveBack: () => restore(file, previousRunAt) };
}

async function restore(file: string, previousRunAt: number): Promise<void> {
	if (previousRunAt === 0) return unlink(file);
	const seconds = previousRunAt / 1000;
	await utimes(file, seconds, seconds);
}
