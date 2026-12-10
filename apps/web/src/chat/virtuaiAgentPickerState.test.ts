import { expect, test } from "bun:test";
import { pickAgentSelection, shouldRetryAgentList } from "./virtuaiAgentPickerState";

const agents = [
	{ id: "boomi-companion-e7ebeff3", name: "Boomi Companion" },
	{ id: "odoo-project-leader-c250b8a3", name: "Odoo Project Leader" },
];

test("pickAgentSelection keeps a Completions-listed sticky agent", () => {
	expect(pickAgentSelection(agents, "odoo-project-leader-c250b8a3")).toEqual({
		displayId: "odoo-project-leader-c250b8a3",
		shouldPersist: false,
	});
});

test("pickAgentSelection heals an unknown sticky to the first Completions agent", () => {
	expect(pickAgentSelection(agents, "classic-gone")).toEqual({
		displayId: "boomi-companion-e7ebeff3",
		shouldPersist: true,
	});
});

test("pickAgentSelection does not invent a selection when the list is empty", () => {
	expect(pickAgentSelection([], "still-sticky")).toEqual({
		displayId: "still-sticky",
		shouldPersist: false,
	});
});

test("shouldRetryAgentList polls while empty or failed, then stops when ready", () => {
	expect(shouldRetryAgentList("loading", 0, 1, 30)).toBe(true);
	expect(shouldRetryAgentList("empty", 0, 5, 30)).toBe(true);
	expect(shouldRetryAgentList("error", 0, 5, 30)).toBe(true);
	expect(shouldRetryAgentList("ready", 2, 5, 30)).toBe(false);
	expect(shouldRetryAgentList("empty", 0, 30, 30)).toBe(false);
});
