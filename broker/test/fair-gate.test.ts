import { expect, setSystemTime, test } from "bun:test";
import { AdmissionError, FairGate } from "../src/fair-gate.ts";

const signal = new AbortController().signal;

async function expectAdmissionFailure(promise: Promise<unknown>, reason: AdmissionError["reason"]): Promise<void> {
	await expect(promise).rejects.toBeInstanceOf(AdmissionError);
	await expect(promise).rejects.toHaveProperty("reason", reason);
}

test("a backlogged session yields to other sessions, with FIFO inside each session", async () => {
	const gate = new FairGate({ concurrency: 1, maxWaitMs: Infinity });
	const release = await gate.acquire("a", signal);
	const order: string[] = [];
	const enter = async (session: string, id: string) => {
		const leave = await gate.acquire(session, signal);
		order.push(id);
		leave();
	};
	const waiting = [enter("a", "a1"), enter("a", "a2"), enter("b", "b1"), enter("b", "b2"), enter("c", "c1")];

	release();
	await Promise.all(waiting);
	expect(order).toEqual(["b1", "c1", "a1", "b2", "a2"]);
});

test("a permit holds a concurrency slot until released, and releasing twice cannot free another slot", async () => {
	const gate = new FairGate({ concurrency: 2 });
	expect(gate.idle).toBe(true);
	const first = await gate.acquire("a", signal);
	const second = await gate.acquire("b", signal);
	expect(gate.idle).toBe(false);
	await expectAdmissionFailure(gate.acquire("c", signal, true), "busy");

	const third = gate.acquire("c", signal);
	first();
	first();
	const releaseThird = await third;
	await expectAdmissionFailure(gate.acquire("d", signal, true), "busy");
	second();
	const releaseFourth = await gate.acquire("d", signal, true);
	releaseThird();
	expect(gate.idle).toBe(false);
	releaseFourth();
	expect(gate.idle).toBe(true);
});

test("a cancelled waiter leaves the queue and cannot acquire during abort dispatch", async () => {
	const gate = new FairGate({ concurrency: 1 });
	const release = await gate.acquire("held", signal);
	const controller = new AbortController();
	controller.signal.addEventListener("abort", release, { once: true });
	let started = false;
	const cancelled = gate.acquire("cancelled", controller.signal, false, () => {
		started = true;
	});
	const next = gate.acquire("next", signal);
	const reason = new Error("caller cancelled");

	controller.abort(reason);
	await expect(cancelled).rejects.toBe(reason);
	await expect(gate.acquire("already cancelled", controller.signal)).rejects.toBe(reason);
	const releaseNext = await next;
	releaseNext();
	expect(started).toBe(false);
});

test("a queued deadline expires without needing a release or a paced wake", async () => {
	const gate = new FairGate({ concurrency: 1, maxWaitMs: 25 });
	const release = await gate.acquire("held", signal);
	const start = performance.now();
	await expectAdmissionFailure(gate.acquire("waiting", signal), "timeout");
	expect(performance.now() - start).toBeGreaterThanOrEqual(24);
	release();
	const releaseNext = await gate.acquire("next", signal, true);
	releaseNext();
});

test("one session can queue eight waiters without crowding out another session", async () => {
	const gate = new FairGate({ concurrency: 1, maxWaitMs: Infinity });
	const release = await gate.acquire("burst", signal);
	let admittedFromBurst = 0;
	const burst = Array.from({ length: 8 }, async () => {
		const leave = await gate.acquire("burst", signal);
		admittedFromBurst++;
		leave();
	});
	await expectAdmissionFailure(gate.acquire("burst", signal), "full");
	const sibling = gate.acquire("sibling", signal);

	release();
	const releaseSibling = await sibling;
	expect(admittedFromBurst).toBe(0);
	releaseSibling();
	await Promise.all(burst);
	expect(admittedFromBurst).toBe(8);
});

test("the waiting queue is bounded, abort frees space, and close rejects remaining waiters", async () => {
	const gate = new FairGate({ concurrency: 1, maxWaitMs: Infinity });
	const release = await gate.acquire("held", signal);
	const controller = new AbortController();
	const cancelled = gate.acquire("cancelled", controller.signal);
	const waiting = Array.from({ length: 63 }, (_, i) =>
		gate.acquire(String(i), signal).catch((error: unknown) => error),
	);
	await expectAdmissionFailure(gate.acquire("extra", signal), "full");
	controller.abort();
	await expect(cancelled).rejects.toBe(controller.signal.reason);
	const replacement = gate.acquire("extra", signal);

	gate.close();
	release();
	await expectAdmissionFailure(replacement, "closed");
	for (const error of await Promise.all(waiting)) {
		expect(error).toBeInstanceOf(AdmissionError);
		expect(error).toHaveProperty("reason", "closed");
	}
	await expectAdmissionFailure(gate.acquire("future", signal), "closed");
});

test("pacing does not store idle credit or catch up after a late wake", async () => {
	const gap = 30;
	const gate = new FairGate({ requestsPerMinute: 60_000 / gap });
	await Bun.sleep(gap * 2);
	const release = await gate.acquire("a", signal, true);
	release();
	await expectAdmissionFailure(gate.acquire("b", signal, true), "busy");

	const enter = async (session: string) => {
		await gate.acquire(session, signal);
		return performance.now();
	};
	const first = enter("a");
	const second = enter("b");
	const third = enter("a");
	// Block multiple intervals so the pending wake has already missed several hypothetical sends.
	Bun.sleepSync(gap * 4);
	const [b, a1, a2] = await Promise.all([second, first, third]);
	expect(a1 - b).toBeGreaterThanOrEqual(gap - 1);
	expect(a2 - a1).toBeGreaterThanOrEqual(gap - 1);
});

test("a stale immediate send fails without blocking the next send", async () => {
	const gate = new FairGate({ concurrency: 1, requestsPerMinute: 60 });
	const unavailable = new AdmissionError("unavailable");
	const rejected = gate.acquire("disabled", signal, true, () => {
		throw unavailable;
	});
	await expect(rejected).rejects.toBe(unavailable);
	const release = await gate.acquire("enabled", signal, true);
	release();
});

test("immediate and dequeued sends start synchronously, before a later cooldown", async () => {
	const gate = new FairGate({ concurrency: 1 });
	const starts: string[] = [];
	const first = gate.acquire("first", signal, false, () => starts.push("first"));
	expect(starts).toEqual(["first"]);
	const queued = gate.acquire("queued", signal, false, () => starts.push("queued"));
	expect(starts).toEqual(["first"]);

	const releaseFirst = await first;
	releaseFirst();
	gate.cooldown(1_000);
	expect(starts).toEqual(["first", "queued"]);
	const releaseQueued = await queued;
	releaseQueued();

	await expectAdmissionFailure(
		gate.acquire("later", signal, true, () => starts.push("later")),
		"busy",
	);
	expect(starts).toEqual(["first", "queued"]);
});

test("an account disabled while queued leaves the same paced tick for its shared-budget sibling", async () => {
	const gate = new FairGate({ requestsPerMinute: 1_500 });
	await gate.acquire("first", signal);
	const unavailable = new AdmissionError("unavailable");
	let disabled = false;
	const rejected = gate
		.acquire("stale", signal, false, () => {
			if (disabled) throw unavailable;
		})
		.catch((error: unknown) => error);
	let siblingAdmitted = false;
	const sibling = gate.acquire("sibling", signal).then(() => {
		siblingAdmitted = true;
	});
	disabled = true;

	const failure = await rejected;
	// Both settlements from one wake have run before the rejected waiter's continuation resumes.
	const admittedOnSameTick = siblingAdmitted;
	await sibling;
	expect(failure).toBe(unavailable);
	expect(admittedOnSameTick).toBe(true);
});

test("a paced waiter times out before a later eligible start", async () => {
	const gate = new FairGate({ requestsPerMinute: 60, maxWaitMs: 20 });
	await gate.acquire("first", signal);
	await expectAdmissionFailure(gate.acquire("waiting", signal), "timeout");
	await expectAdmissionFailure(gate.acquire("next", signal, true), "busy");
});

test("cooldown extends a pending wake, survives wall-clock jumps, and resumes normal spacing", async () => {
	const gap = 25;
	const gate = new FairGate({ requestsPerMinute: 60_000 / gap });
	await gate.acquire("first", signal);
	const enter = async (session: string) => {
		await gate.acquire(session, signal);
		return performance.now();
	};
	const next = enter("next");
	const last = enter("last");
	expect(gate.idle).toBe(false);
	const cooldown = 75;
	const start = performance.now();
	gate.cooldown(cooldown);
	gate.cooldown(1);
	try {
		setSystemTime(new Date("2050-01-01T00:00:00Z"));
		await expectAdmissionFailure(gate.acquire("cannot jump ahead", signal, true), "busy");
		const [nextAt, lastAt] = await Promise.all([next, last]);
		expect(gate.idle).toBe(true);
		expect(nextAt - start).toBeGreaterThanOrEqual(cooldown - 1);
		expect(lastAt - nextAt).toBeGreaterThanOrEqual(gap - 1);
	} finally {
		setSystemTime();
		gate.close();
	}
});
