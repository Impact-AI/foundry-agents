import { createHash } from "node:crypto";
import { reportFailure } from "@platform/config";
import { todayUtc } from "@platform/prompt";
import type { HistoryStoreKind } from "../settings";

/**
 * What is remembered, as a typed turn sends it: the block as it was rendered
 * when the thread's window last started, kept on the thread's document, so
 * the instructions — where the block rides — stay the same byte for byte
 * from turn to turn and the model's prompt cache holds. Memory is extracted
 * a while after a turn and so can change mid-conversation, but whatever it
 * learns from this thread is already in this thread's history; read fresh,
 * every extraction would miss the whole cache.
 *
 * The window starts at the thread's first turn, and on the own store each
 * time its history start moves (a cut), which misses the cache anyway. A
 * thread on the service's conversations has no cut; there the snapshot is
 * taken again on the first turn of a new UTC day, the moment the date line
 * in the same instructions changes and misses the cache anyway, so the
 * refresh costs nothing and a snapshot is never more than a day old.
 *
 * Memory is still read on every turn, through its cache, and the snapshot
 * stands only while every statement it was taken from is still remembered:
 * a statement removed, corrected or forgotten — by the person or by an
 * extraction that contradicts it — is never sent again. The snapshot keeps
 * a short hash of each statement for that test, never the statements
 * themselves beside the block. An edit of the person's also clears the
 * snapshot on every thread of theirs (`clearMemorySnapshots`), so what they
 * wrote reaches their next turn, and a turn that writes a snapshot reads
 * memory again, uncached, and takes it off when a statement in it is gone
 * (`heldStill`), so an edit between its read and its write leaves none;
 * and a fresh read that fails sends nothing, as a turn without a snapshot
 * would, since it cannot tell what still holds.
 */
export interface MemorySnapshot {
	/** The rendered block, or null when nothing was remembered. */
	block: string | null;
	/** A short hash of each statement the block was rendered from. */
	held: string[];
	/** When it was taken, ISO UTC. */
	at: string;
}

/** What a turn read of memory just now: the statements, newest first, or null when they could not be read; and their block. */
export interface FreshMemory {
	statements: readonly string[] | null;
	block: string | null;
}

const digest = (statement: string) =>
	createHash("sha256").update(statement).digest("hex").slice(0, 16);

function isSnapshot(value: unknown): value is MemorySnapshot {
	if (!value || typeof value !== "object") return false;
	const { block, held, at } = value as Record<string, unknown>;
	return (
		(block === null || typeof block === "string") &&
		Array.isArray(held) &&
		held.every((h) => typeof h === "string") &&
		typeof at === "string" &&
		Number.isFinite(Date.parse(at))
	);
}

/**
 * The block a turn sends, and the snapshot to keep when it took one. `stored`
 * is the thread document's `memory`, as read; `started` says the thread's
 * window starts on this turn (the own store's history start moved).
 */
export function chooseMemory(
	stored: unknown,
	fresh: FreshMemory,
	window: { started: boolean; store: HistoryStoreKind },
	now: Date = new Date(),
): { block: string | null; snapshot?: MemorySnapshot } {
	if (fresh.statements === null) return { block: null };
	if (stored != null && !isSnapshot(stored))
		reportFailure(
			"agent",
			"a thread's memory snapshot could not be read",
			new Error("not a snapshot"),
		);
	const held = isSnapshot(stored) ? stored : null;
	const remembered = new Set(fresh.statements.map(digest));
	const stands =
		held &&
		!window.started &&
		!(window.store === "foundry" && held.at.slice(0, 10) !== todayUtc(now)) &&
		held.held.every((h) => remembered.has(h));
	if (stands) return { block: held.block };
	return {
		block: fresh.block,
		snapshot: {
			block: fresh.block,
			held: [...remembered],
			at: now.toISOString(),
		},
	};
}

/** Whether every statement `snapshot` was taken from is among `statements`. */
export function heldStill(
	snapshot: MemorySnapshot,
	statements: readonly string[],
): boolean {
	const remembered = new Set(statements.map(digest));
	return snapshot.held.every((h) => remembered.has(h));
}
