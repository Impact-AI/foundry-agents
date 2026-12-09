import { expect, test } from "bun:test";
import { lexicalText } from "./lexical";

test("a balanced phrase quote survives; an unbalanced one goes; operators and a leading hyphen go", () => {
	expect(lexicalText('"Narrow Field Camera" headland')).toBe(
		'"Narrow Field Camera" headland',
	);
	expect(lexicalText('"Narrow Field Camera headland')).toBe(
		"Narrow Field Camera headland",
	);
	expect(lexicalText("nfc +images | video*")).toBe("nfc images video");
	expect(lexicalText("-headland north-south")).toBe("headland north-south");
	expect(lexicalText('-refunds "open quote * (policy)?')).toBe(
		"refunds open quote policy",
	);
});

test("a hyphen behind a backslash leads its token once the backslash is gone, and goes with it", () => {
	expect(lexicalText("depot \\-rollout")).toBe("depot rollout");
	expect(lexicalText("depot \\\\--rollout north\\-south")).toBe(
		"depot rollout north south",
	);
});

test("text that was nothing but operators is empty; a long text is cut on a word and left balanced", () => {
	expect(lexicalText("*** (|) ***")).toBe("");
	expect(lexicalText("")).toBe("");
	const out = lexicalText(`${'"a phrase" '.repeat(200)}tail`);
	expect(out.length).toBeLessThanOrEqual(400);
	expect((out.match(/"/g) ?? []).length % 2).toBe(0);
});
