// Orders cold prefix writes and retains warm entries for their conservative provider cache lifetime.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Reports whether a first sender reached a provider response that made its prefix readable. */
export type ReleaseWarmup = (isWarm: boolean) => void;

interface PendingPrefix {
	state: "pending";
	/** When a pending entry stops holding the senders that wait on it. */
	waitEndsAt: number;
	completed: Promise<boolean>;
	resolve: (isWarm: boolean) => void;
}

type PrefixEntry = PendingPrefix | { state: "warm"; expiresAt: number };

const cacheLifetimeMs = 5 * 60 * 1000;
// Siblings of an OpenAI leader wait for its whole first response, usually 2 to 9 seconds. Beyond this a slow leader
// costs each waiting sibling more time than a cache hit saves.
const maxWaitMs = 10 * 1000;
const wireHash = /^[0-9a-f]{64}$/;
const hintRecord = /^([0-9a-f]{64} [0-9]{1,16}) ([0-9a-f]{64})$/;

/** Lets one sender populate each cold prefix while its siblings wait, up to a cap, for the prefix to be readable. */
export class PrefixWarmup {
	private readonly prefixes = new Map<string, PrefixEntry>();
	private readonly storeDir?: string;
	private isDisposed = false;

	constructor(storeDir?: string) {
		this.storeDir = storeDir;
	}

	/** Admits warm system prefixes immediately; cold arrivals acquire the shared prefix before the exact prefix. */
	async enter(key: string, signal: AbortSignal | undefined, sharedKey?: string): Promise<ReleaseWarmup | undefined> {
		if (this.isDisposed || signal?.aborted) return undefined;
		// Only new arrivals bypass the exact prefix. A cold cohort keeps its original order through both gates.
		if (sharedKey !== undefined && this.isSharedWarm(sharedKey)) return undefined;
		const releases: ReleaseWarmup[] = [];
		for (const prefix of new Set([sharedKey, key])) {
			if (prefix === undefined) continue;
			const release = await this.acquire(prefix, signal, sharedKey);
			if (release) releases.push(release);
			if (!signal?.aborted && !this.isDisposed) continue;
			for (const acquired of releases) acquired(false);
			return undefined;
		}
		if (!releases.length) return undefined;
		return (isWarm) => {
			for (const release of releases) release(isWarm);
		};
	}

	/** Refreshes only the shared head after a productive request, never from a worker's uptime. */
	touchShared(key: string, startedAt: number): void {
		const now = Date.now();
		const expiresAt = startedAt + cacheLifetimeMs;
		if (this.isDisposed || startedAt > now || expiresAt <= now) return;
		const entry = this.prefixes.get(key);
		if (entry?.state === "warm" && entry.expiresAt >= expiresAt) return;
		if (!entry) this.prune();
		this.prefixes.set(key, { state: "warm", expiresAt });
		if (entry?.state === "pending") entry.resolve(true);
		this.writeHint(key, expiresAt);
	}

	/** Unblocks all waiting senders when their owning team closes. */
	dispose(): void {
		this.isDisposed = true;
		for (const entry of this.prefixes.values()) if (entry.state === "pending") entry.resolve(false);
		this.prefixes.clear();
	}

	private isSharedWarm(key: string): boolean {
		const entry = this.prefixes.get(key);
		if (entry?.state === "warm" && entry.expiresAt > Date.now()) return true;
		const file = this.hintFile(key);
		if (!file) return false;
		try {
			const match = hintRecord.exec(readFileSync(file, "utf8"));
			if (!match || !match[1].startsWith(`${key} `)) return false;
			// A racing read can see an incomplete or mixed record. Treat it like a miss.
			if (createHash("sha256").update(match[1]).digest("hex") !== match[2]) return false;
			const expiresAt = Number(match[1].slice(key.length + 1));
			const now = Date.now();
			return expiresAt > now && expiresAt <= now + cacheLifetimeMs;
		} catch {
			return false;
		}
	}

	private writeHint(key: string, expiresAt: number): void {
		if (expiresAt <= Date.now()) return;
		const file = this.hintFile(key);
		if (!file || !this.storeDir) return;
		try {
			mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
			const record = `${key} ${expiresAt}`;
			writeFileSync(file, `${record} ${createHash("sha256").update(record).digest("hex")}`, { mode: 0o600 });
		} catch {
			// The team-local entry is sufficient when the optional store is unavailable.
		}
	}

	private hintFile(key: string): string | undefined {
		// Keys are untrusted IPC data. The 4,096 fixed slots bound storage; a collision only loses a hint.
		return this.storeDir && wireHash.test(key) ? join(this.storeDir, key.slice(0, 3)) : undefined;
	}

	private async acquire(
		key: string,
		signal: AbortSignal | undefined,
		sharedKey: string | undefined,
	): Promise<ReleaseWarmup | undefined> {
		const cancelled = Promise.withResolvers<false>();
		const abort = () => cancelled.resolve(false);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			while (!this.isDisposed && !signal?.aborted) {
				const entry = this.prefixes.get(key);
				if (!entry || (entry.state === "warm" && entry.expiresAt <= Date.now())) return this.lead(key, sharedKey);
				if (entry.state === "warm") return undefined;
				// Past the cap a sender goes unwarmed and leaves the entry to its leader, whose release still warms it.
				const remainingMs = entry.waitEndsAt - Date.now();
				if (remainingMs <= 0) return undefined;
				const capped = Promise.withResolvers<"capped">();
				const timer = setTimeout(() => capped.resolve("capped"), remainingMs);
				const outcome = await Promise.race([entry.completed, cancelled.promise, capped.promise]);
				clearTimeout(timer);
				if (outcome === "capped") return undefined;
			}
			return undefined;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	private prune(): void {
		// Expired keys are removed when new work arrives, so distinct checkpoints do not accumulate forever.
		for (const [prefix, entry] of this.prefixes) {
			if (entry.state === "warm" && entry.expiresAt <= Date.now()) this.prefixes.delete(prefix);
		}
	}

	private lead(key: string, sharedKey: string | undefined): ReleaseWarmup {
		this.prune();
		const expiresAt = Date.now() + cacheLifetimeMs;
		const completed = Promise.withResolvers<boolean>();
		const entry: PendingPrefix = {
			state: "pending",
			waitEndsAt: Date.now() + maxWaitMs,
			completed: completed.promise,
			resolve: completed.resolve,
		};
		this.prefixes.set(key, entry);
		let isReleased = false;
		return (isWarm) => {
			if (isReleased) return;
			isReleased = true;
			if (this.prefixes.get(key) !== entry) return;
			if (isWarm) {
				this.prefixes.set(key, { state: "warm", expiresAt });
				if (key === sharedKey) this.writeHint(key, expiresAt);
			} else this.prefixes.delete(key);
			entry.resolve(isWarm);
		};
	}
}
