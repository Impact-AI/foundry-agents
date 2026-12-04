import { expect, test } from "bun:test";
import { NOT_AVAILABLE_OUTPUT } from "../../contract/host";
import { continuations, type StoredItem, threadMessages } from "./input";

const said = (id: string, text: string): StoredItem => ({
	id,
	type: "message",
	role: "user",
	content: [{ type: "input_text", text }],
});
const answered = (id: string, text: string): StoredItem => ({
	id,
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text }],
});
const conversation = [
	said("u1", "First."),
	answered("a1", "One."),
	said("u2", "Second.\n[picture: shown once, not kept]"),
	{
		id: "c1",
		type: "function_call",
		call_id: "call_1",
		name: "shelf",
		arguments: "{}",
	},
	{ id: "o1", type: "function_call_output", call_id: "call_1", output: "{}" },
	answered("a2", "Two."),
];

test("a thread shows the person's words and the answers, each at its own time, a picture by its slot; calls and outputs are not shown", () => {
	const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
	const messages = threadMessages(
		conversation.map((item, i) => ({ item, at: at(i + 1) })),
	);
	expect(messages.map((m) => [m.id, m.createdAt, m.imageSlots])).toEqual([
		["u1", at(1), 0],
		["a1", at(2), 0],
		["u2", at(3), 1],
		["a2", at(6), 0],
	]);
	expect(messages[2]?.text).toBe("Second.");
});

test("the browser's continuations of the person's latest message are counted by the runs of outputs that answer a control, a held output of the backend's beside one counted with it", () => {
	const controls = new Set(["showShelf"]);
	const call = (id: string, name: string): StoredItem => ({
		id: `c_${id}`,
		type: "function_call",
		call_id: id,
		name,
		arguments: "{}",
	});
	const output = (id: string): StoredItem => ({
		id: `o_${id}`,
		type: "function_call_output",
		call_id: id,
		output: "{}",
	});
	const newestFirst = (items: StoredItem[]) => [...items].reverse();
	const thread = [
		said("u1", "First."),
		call("old", "showShelf"),
		output("old"),
		said("u2", "Second."),
		// The backend's tool, answered inside the run: no continuation.
		call("find", "shelf"),
		output("find"),
		// A mixed response: the backend's output held, then the browser's two answers.
		call("find2", "shelf"),
		call("show1", "showShelf"),
		call("show2", "showShelf"),
		output("find2"),
		output("show1"),
		output("show2"),
		answered("a1", "One."),
		call("show3", "showShelf"),
		output("show3"),
		answered("a2", "Two."),
		// Left open: not yet a continuation.
		call("show4", "showShelf"),
	];
	expect(continuations(newestFirst(thread), controls)).toBe(2);
	expect(continuations(newestFirst(thread.slice(0, 4)), controls)).toBe(0);
	expect(continuations([], controls)).toBe(0);
});

test("an output the host wrote itself for a control the client lacks starts no run, so it is no continuation", () => {
	const item = (id: string, rest: Partial<StoredItem>): StoredItem => ({
		id,
		type: "function_call",
		...rest,
	});
	const oldestFirst = [
		said("u1", "First."),
		item("c1", { call_id: "hide", name: "hideShelf", arguments: "{}" }),
		item("o1", {
			type: "function_call_output",
			call_id: "hide",
			output: NOT_AVAILABLE_OUTPUT,
		}),
		answered("a1", "In words, then."),
		item("c2", { call_id: "show", name: "showShelf", arguments: "{}" }),
	];
	expect(
		continuations(oldestFirst.reverse(), new Set(["hideShelf", "showShelf"])),
	).toBe(0);
});
