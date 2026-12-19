import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { PiEvent, WsPush } from "@thinkrail/contracts";
import { WS_CHANNELS } from "@thinkrail/contracts";
import { enterDefaultWorkspace, openFixtureProject, revealDockedChat } from "./fixtures/app";
import { moveMouseToChatViewport, readChatScrollGeometry } from "./fixtures/chatScroll";
import { E2E_FIXTURE_REPO } from "./fixtures/paths";
import { seedWorkspaceSession } from "./fixtures/sessions";
import { interceptAppWire, playStreamReplay, type StreamReplay } from "./fixtures/streamReplay";

const BASE_TS = 1_701_000_000_000;
const MEDIA_DIR =
	"/Users/pc/Library/Application Support/Cursor/AgentStores/cursor_agent_stores/bc-d0813922-ffdc-4133-bf14-65f42a641fdc/files/media";

const push = (sessionId: string, event: PiEvent) =>
	JSON.stringify({
		channel: WS_CHANNELS.piEvent,
		data: { sessionId, event },
	} satisfies WsPush);

/** Thinking + tool + answer frames shaped like VirtuAI Completions paint(). */
function workingBadgeReplay(sessionId: string): StreamReplay {
	const thinking1 = "I should inspect the scroll anchor next.";
	const thinking2 = `${thinking1}\nThen exercise the Working badge popover.`;
	const finalText =
		"Scroll stayed put while Working collapsed. The final answer is the only prose in the thread.";
	const frame = (content: unknown[]) =>
		push(sessionId, {
			type: "message_update",
			assistantMessageEvent: {
				type: "text",
				partial: { role: "assistant", content, stopReason: "stop" },
			},
		} as unknown as PiEvent);

	return {
		steps: [
			[push(sessionId, { type: "agent_start" }), push(sessionId, { type: "turn_start" })],
			[frame([{ type: "thinking", thinking: thinking1 }])],
			[frame([{ type: "thinking", thinking: thinking2 }])],
			[
				frame([
					{ type: "thinking", thinking: thinking2 },
					{
						type: "toolCall",
						id: "read-scroll",
						name: "read",
						arguments: { path: "apps/web/src/chat/useChatScroll.ts" },
					},
				]),
			],
			[
				frame([
					{ type: "thinking", thinking: thinking2 },
					{
						type: "toolCall",
						id: "read-scroll",
						name: "read",
						arguments: { path: "apps/web/src/chat/useChatScroll.ts" },
					},
					{ type: "text", text: finalText },
				]),
				push(sessionId, {
					type: "tool_execution_start",
					toolCallId: "read-scroll",
					toolName: "read",
					args: { path: "apps/web/src/chat/useChatScroll.ts" },
				} as PiEvent),
				push(sessionId, {
					type: "tool_execution_end",
					toolCallId: "read-scroll",
					toolName: "read",
					isError: false,
					result: { content: [{ type: "text", text: "export function useChatScroll() {}" }] },
				} as PiEvent),
				push(sessionId, { type: "agent_end", messages: [], willRetry: false }),
				push(sessionId, { type: "agent_settled", terminal: null }),
			],
		],
		finalTail: finalText.slice(-40),
	};
}

test("Working badge collapses live activity; popover shows detail; scroll holds", async ({
	page,
}) => {
	test.setTimeout(60_000);
	const repo = realpathSync(E2E_FIXTURE_REPO);
	const history = Array.from({ length: 18 }, (_, turn) => [
		{
			role: "user" as const,
			text: `Earlier request ${turn + 1}: keep this paragraph in view while the agent works.`,
			timestamp: BASE_TS + turn * 8_000,
		},
		{
			role: "assistant" as const,
			text: Array.from(
				{ length: 4 },
				(_, block) => `Historical answer ${turn + 1}.${block + 1}: ${"stable layout ".repeat(12)}.`,
			).join("\n\n"),
			timestamp: BASE_TS + turn * 8_000 + 1_000,
		},
	]).flat();

	const wire = await interceptAppWire(page);
	await openFixtureProject(page);
	const chat = seedWorkspaceSession(repo, {
		name: "working-badge",
		messages: [
			...history,
			{
				role: "user",
				text: "Run a long turn with reasoning and tools so Working collapses them.",
				timestamp: BASE_TS + 200_000,
			},
		],
	});
	await enterDefaultWorkspace(page);
	await revealDockedChat(page);
	const composer = page.getByTestId("chat-input");
	await expect(composer).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Run a long turn with reasoning and tools")).toBeVisible({
		timeout: 30_000,
	});

	const chatScroll = page.getByTestId("chat-scroll").filter({ visible: true });
	await expect(chatScroll.locator('[data-testid="virtuoso-scroller"]')).toBeVisible();

	await composer.fill("Continue with reasoning and a tool read.");
	const socket = wire();
	const replay = workingBadgeReplay(chat.id);
	const warmSteps = replay.steps.slice(0, 3);
	const moreLiveSteps = replay.steps.slice(3, -1);
	const settleSteps = replay.steps.slice(-1);
	await composer.press("Enter");
	await page.waitForTimeout(250);
	await playStreamReplay(socket, { steps: warmSteps, finalTail: replay.finalTail }, 180);

	const badge = page.getByTestId("working-badge");
	await expect(badge).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("thinking-group-text")).toHaveCount(0);
	await expect(page.getByText("I should inspect the scroll anchor next.")).toHaveCount(0);

	await badge.click();
	const panel = page.getByTestId("working-badge-panel");
	await expect(panel).toBeVisible();
	await expect(panel.getByTestId("thinking-group-text")).toContainText("scroll anchor");
	mkdirSync(MEDIA_DIR, { recursive: true });
	const shot = join(MEDIA_DIR, "working-badge.png");
	await chatScroll.screenshot({ path: shot });
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);

	// Scroll mid-thread while the agent is already working — collapse must not yank this.
	await moveMouseToChatViewport(page, chatScroll);
	await page.mouse.wheel(0, -2_400);
	await expect(chatScroll).toHaveAttribute("data-follow-state", "detached");
	const midGeometry = await readChatScrollGeometry(chatScroll);
	expect(midGeometry.distanceFromEnd).toBeGreaterThan(80);

	await playStreamReplay(socket, { steps: moreLiveSteps, finalTail: replay.finalTail }, 180);
	await expect(chatScroll).toHaveAttribute("data-follow-state", "detached");
	const duringGeometry = await readChatScrollGeometry(chatScroll);
	expect(Math.abs(duringGeometry.scrollTop - midGeometry.scrollTop)).toBeLessThan(120);

	await playStreamReplay(socket, { steps: settleSteps, finalTail: replay.finalTail }, 120);
	await expect(chatScroll).toHaveAttribute("data-follow-state", "detached");
	const afterGeometry = await readChatScrollGeometry(chatScroll);
	expect(Math.abs(afterGeometry.scrollTop - midGeometry.scrollTop)).toBeLessThan(160);

	// Settle collapses the badge; final answer exists in the session even if virtualized away.
	await expect(page.getByTestId("working-badge")).toHaveCount(0);
	await page.mouse.wheel(0, 8_000);
	await expect(page.getByText("Scroll stayed put while Working collapsed")).toBeVisible({
		timeout: 20_000,
	});
});
