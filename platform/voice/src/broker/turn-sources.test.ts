import { expect, test } from "bun:test";
import { TurnSources } from "./turn-sources";

const note = { id: "note", title: "Audit Note" };
const plan = { id: "plan", title: "Rollout Plan" };
const atlas = { id: "atlas", title: "The Atlas" };

test("a turn answered over several responses names its sources across all of them: a document a later answer names is sent then, and none twice", () => {
	const turn = new TurnSources();
	turn.add([note, plan, atlas]);
	// The line spoken while a control opens the first document names only that one.
	expect(turn.after("I am opening the Audit Note.")).toEqual([note]);
	// The reply after the controls names the others: they are not lost with the first line.
	expect(turn.after("The Rollout Plan and The Atlas agree with it.")).toEqual([
		plan,
		atlas,
	]);
	expect(turn.after("That is all three.")).toEqual([]);
});

test("words that name none keep everything retrieved, once; a new turn starts from nothing", () => {
	const turn = new TurnSources();
	expect(turn.after("Hello.")).toEqual([]);
	turn.add([note]);
	turn.add([note, plan]);
	expect(turn.after("Here is what I found.")).toEqual([note, plan]);
	expect(turn.after("Anything else?")).toEqual([]);
	turn.begin();
	expect(turn.after("The Audit Note again.")).toEqual([]);
	turn.add([note]);
	expect(turn.after("It says so.")).toEqual([note]);
});
