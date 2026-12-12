// Covers the once-a-day turn of context files upkeep: when it is given, when it is refused and how it is given back.
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeUpkeepTurn, takeUpkeepTurnNow } from "../src/extensions/context-upkeep/upkeep-turn.ts";

describe("takeUpkeepTurn", () => {
	let sessionDir: string;
	const turnFile = () => join(sessionDir, ".context-upkeep-turn");

	/** Makes the latest run look as if it started `hours` ago, and returns that time. */
	function ageTurn(hours: number): number {
		const seconds = Math.floor(Date.now() / 1000) - hours * 3600;
		utimesSync(turnFile(), seconds, seconds);
		return seconds * 1000;
	}

	beforeEach(() => {
		sessionDir = mkdtempSync(join(tmpdir(), "pi-upkeep-turn-"));
	});

	afterEach(() => {
		rmSync(sessionDir, { recursive: true, force: true });
	});

	it("gives a project its first turn, and refuses another within a day", async () => {
		expect((await takeUpkeepTurn(sessionDir))?.previousRunAt).toBe(0);
		expect(await takeUpkeepTurn(sessionDir)).toBeUndefined();
		ageTurn(23);
		expect(await takeUpkeepTurn(sessionDir)).toBeUndefined();
	});

	it("gives the turn again after a day, with the time of the run before", async () => {
		await takeUpkeepTurn(sessionDir);
		const previous = ageTurn(25);
		expect((await takeUpkeepTurn(sessionDir))?.previousRunAt).toBe(previous);
		expect(Date.now() - statSync(turnFile()).mtimeMs).toBeLessThan(60_000);
	});

	it("gives a turn back, so that the next call takes it: after no run before, and after an earlier one", async () => {
		await (await takeUpkeepTurn(sessionDir))!.giveBack();
		expect(existsSync(turnFile())).toBe(false);

		await takeUpkeepTurn(sessionDir);
		const previous = ageTurn(25);
		await (await takeUpkeepTurn(sessionDir))!.giveBack();
		expect(statSync(turnFile()).mtimeMs).toBe(previous);
		expect((await takeUpkeepTurn(sessionDir))?.previousRunAt).toBe(previous);
	});

	it("gives a run the user asked for its turn within the day, and counts it as the day's run", async () => {
		await takeUpkeepTurn(sessionDir);
		const previous = ageTurn(1);
		expect((await takeUpkeepTurnNow(sessionDir))?.previousRunAt).toBe(previous);
		expect(await takeUpkeepTurn(sessionDir)).toBeUndefined();
	});
});
