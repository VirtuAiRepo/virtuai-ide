import { expect, test } from "bun:test";
import { scopesForResult } from "./historyScopes";

test("scopesForResult defaults to all IDE scopes when backend omits availableScopes", () => {
	expect(scopesForResult(null)).toEqual(["chat", "workspace", "project", "all"]);
	expect(
		scopesForResult({
			prompts: [],
			messages: [],
			promptTotal: 0,
			messageTotal: 0,
			indexing: false,
		}),
	).toEqual(["chat", "workspace", "project", "all"]);
});

test("scopesForResult narrows to VirtuAI Completions scopes", () => {
	expect(
		scopesForResult({
			prompts: [],
			messages: [],
			promptTotal: 0,
			messageTotal: 0,
			indexing: false,
			availableScopes: ["chat", "workspace"],
			emptyReason: "no-conversations",
		}),
	).toEqual(["chat", "workspace"]);
});
