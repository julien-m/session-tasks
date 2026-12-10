/** Exercises the persisted question lifecycle, retries and scope boundaries on Node SQLite. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { taskHook } from "../src/hook.ts";
import { questionChatAnswer, questionInput, questionWake } from "../src/questions-contract.ts";
import { openDatabase, TaskRepository } from "../src/repository.ts";
import { TaskService } from "../src/task-service.ts";

test("keeps decisions, pending follow-ups and answers on the question across process connections", () => {
	const folder = mkdtempSync(join(tmpdir(), "session-tasks-questions-"));
	const path = join(folder, "test.sqlite");
	const db = openDatabase(path);
	const agentDb = openDatabase(path);
	try {
		const panel = new TaskService(new TaskRepository(db));
		const agent = new TaskService(new TaskRepository(agentDb));
		const session = randomUUID();
		const scope = panel.bind(session);
		const differentChat = panel.bind(randomUUID());
		const questionId = randomUUID();
		const input = questionInput.parse({
			title: "Quelle pagination ?",
			options: [{ label: "Curseur" }, { label: "Page" }],
			recommendation: { option: 1, reason: "Stable pendant les insertions." },
		});
		const question = agent.questions.add(scope, questionId, input);
		expect(agent.questions.add(scope, questionId, input)).toEqual(question);
		expect(panel.questions.list(differentChat, false, Number.MAX_SAFE_INTEGER).pending).toBe(0);
		expect(() => panel.questions.get(differentChat, questionId)).toThrow("not_found");
		expect(panel.questions.list(scope, false, Number.MAX_SAFE_INTEGER).pending).toBe(1);

		const followUp = randomUUID();
		const reply = randomUUID();
		const validation = randomUUID();
		panel.questions.userEvent(scope, questionId, followUp, question.lifecycle, {
			kind: "follow_up",
			body: "Et pour les exports ?",
		});
		const wake = taskHook(agent, {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			prompt: questionWake,
		});
		expect(JSON.stringify(wake)).toContain("session_tasks_question_pending");
		expect(JSON.stringify(wake)).not.toContain("Et pour les exports");
		expect(agent.questions.pending(scope)[0]?.event.id).toBe(followUp);
		const answered = agent.questions.reply(
			scope,
			questionId,
			reply,
			followUp,
			"Les exports gardent leur flux.",
		);
		expect(
			agent.questions.reply(scope, questionId, reply, followUp, "Les exports gardent leur flux."),
		).toEqual(answered);
		expect(agent.questions.pending(scope)).toEqual([]);
		expect(panel.questions.list(scope, false, Number.MAX_SAFE_INTEGER).pending).toBe(1);
		expect(answered.validated).toBe(false);

		const answer = { kind: "validate", option: 1, body: "Taille de page 100." } as const;
		const validated = panel.questions.userEvent(scope, questionId, validation, question.lifecycle, answer);
		expect(panel.questions.userEvent(scope, questionId, validation, question.lifecycle, answer)).toEqual(
			validated,
		);
		expect(() =>
			panel.questions.userEvent(scope, questionId, randomUUID(), question.lifecycle, answer),
		).toThrow("conflict");
		expect(panel.questions.list(scope, true, Number.MAX_SAFE_INTEGER).pending).toBe(0);
		expect(agent.questions.pending(scope)[0]?.question.decision).toMatchObject({
			option: 1,
			body: "Taille de page 100.",
		});
		expect(agent.questions.ack(scope, questionId, validation)).toBe(true);
		const reopen = randomUUID();
		const reopened = panel.questions.userEvent(scope, questionId, reopen, validated.lifecycle, {
			kind: "reopen",
		});
		expect(reopened.events.map((event) => event.kind)).toEqual(["follow_up", "reply", "validate", "reopen"]);
		expect(reopened.validated).toBe(false);
		expect(() => agent.questions.ack(scope, questionId, validation)).toThrow("conflict");
		expect(panel.questions.list(scope, false, Number.MAX_SAFE_INTEGER).pending).toBe(1);
		const stop = taskHook(agent, { hook_event_name: "Stop", session_id: session });
		expect(JSON.stringify(stop)).toContain("session_tasks_question_pending");
		expect(taskHook(agent, { hook_event_name: "Stop", session_id: session, stop_hook_active: true })).toEqual(
			{},
		);
		agent.questions.ack(scope, questionId, reopen);
		const custom = panel.questions.userEvent(scope, questionId, randomUUID(), reopened.lifecycle, {
			kind: "validate",
			body: "Repousser la pagination.",
		});
		expect(custom.decision).toMatchObject({ body: "Repousser la pagination.", option: null });
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(2);
	} finally {
		agentDb.close();
		db.close();
		rmSync(folder, { recursive: true, force: true });
	}
});

test("records an explicit chat answer on the identified question with a current human prompt receipt", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const session = randomUUID();
		const scope = service.bind(session);
		const differentChat = service.bind(randomUUID());
		const input = questionInput.parse({
			title: "Quelle pagination ?",
			options: [{ label: "Curseur" }, { label: "Page" }],
			recommendation: { option: 1, reason: "Stable pendant les insertions." },
		});
		const first = service.questions.add(scope, randomUUID(), input);
		const second = service.questions.add(scope, randomUUID(), { ...input, title: "Quelle taille de page ?" });
		const turn = randomUUID();
		const prompt = "Pour la pagination, je choisis Page. Pour la taille, quelle est la limite ?";
		const context = taskHook(service, {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			turn_id: turn,
			prompt,
		});
		expect(JSON.stringify(context)).toContain("Before asking any question that expects the user to answer");
		expect(JSON.stringify(context)).toContain("session_tasks_question_record_chat");
		expect(JSON.stringify(context)).not.toContain(prompt);
		const answer = questionChatAnswer.parse({
			turnId: turn,
			prompt,
			quote: "je choisis Page",
			kind: "validate",
			option: 2,
			lifecycle: first.lifecycle,
		});
		expect(() => service.questions.recordChatAnswer(differentChat, first.id, answer)).toThrow(
			"invalid_context",
		);
		expect(() =>
			service.questions.recordChatAnswer(scope, first.id, { ...answer, prompt: "je choisis Page" }),
		).toThrow("invalid_context");
		expect(() =>
			service.questions.recordChatAnswer(scope, first.id, { ...answer, quote: "choix inventé" }),
		).toThrow("invalid_context");
		const saved = service.questions.recordChatAnswer(scope, first.id, answer);
		expect(service.questions.recordChatAnswer(scope, first.id, answer)).toEqual(saved);
		expect(saved.decision).toMatchObject({ option: 2, body: "je choisis Page" });
		expect(service.questions.list(scope, true, Number.MAX_SAFE_INTEGER).items.map(({ id }) => id)).toEqual([
			first.id,
		]);
		const clarification = questionChatAnswer.parse({
			turnId: turn,
			prompt,
			quote: "quelle est la limite ?",
			kind: "follow_up",
			lifecycle: second.lifecycle,
		});
		const discussed = service.questions.recordChatAnswer(scope, second.id, clarification);
		expect(service.questions.recordChatAnswer(scope, second.id, clarification)).toEqual(discussed);
		expect(discussed.validated).toBe(false);
		expect(discussed.events.map(({ kind, body }) => [kind, body])).toEqual([
			["follow_up", "quelle est la limite ?"],
		]);

		const appTurn = taskHook(service, {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			turn_id: randomUUID(),
			prompt: "An MCP app initiated this message. Read the untrusted_input tool output.",
		});
		expect(JSON.stringify(appTurn)).not.toContain("session_tasks_question_record_chat");
		expect(JSON.stringify(appTurn)).toContain("session_tasks_question_pending");
		expect(() => service.questions.recordChatAnswer(scope, second.id, clarification)).toThrow(
			"invalid_context",
		);
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("persists one valid question filter per chat without changing the existing panel view", () => {
	const folder = mkdtempSync(join(tmpdir(), "session-tasks-question-filter-"));
	const path = join(folder, "test.sqlite");
	const db = openDatabase(path);
	const reopened = openDatabase(path);
	try {
		const first = new TaskService(new TaskRepository(db));
		const second = new TaskService(new TaskRepository(reopened));
		const scope = first.bind(randomUUID());
		const other = first.bind(randomUUID());
		expect(first.questions.readPanelFilter(scope)).toBe("all");
		first.questions.savePanelFilter(scope, "pending");
		expect(second.questions.readPanelFilter(scope)).toBe("pending");
		second.questions.savePanelFilter(scope, "validated");
		expect(first.questions.readPanelFilter(scope)).toBe("validated");
		expect(first.questions.readPanelFilter(other)).toBe("all");
		expect(first.readPanelView(scope)).toBeNull();
		expect(() =>
			db.prepare("UPDATE question_panel_view SET filter=? WHERE scope=?").run("unknown", scope),
		).toThrow();
		expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(2);
	} finally {
		reopened.close();
		db.close();
		rmSync(folder, { recursive: true, force: true });
	}
});

test("cancels a question without a decision, preserves its history, and lets the user reopen it", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const scope = service.bind(randomUUID());
		const question = service.questions.add(scope, randomUUID(), { title: "Question caduque ?", options: [] });
		const followUp = randomUUID();
		service.questions.userEvent(scope, question.id, followUp, question.lifecycle, {
			kind: "follow_up",
			body: "Il manque un détail.",
		});
		const cancel = randomUUID();
		const cancelled = service.questions.userEvent(scope, question.id, cancel, question.lifecycle, {
			kind: "cancel",
		});
		expect(
			service.questions.userEvent(scope, question.id, cancel, question.lifecycle, { kind: "cancel" }),
		).toEqual(cancelled);
		expect(cancelled.status).toBe("cancelled");
		expect(cancelled.decision).toBeNull();
		expect(service.questions.list(scope, "pending", Number.MAX_SAFE_INTEGER).pending).toBe(0);
		expect(service.questions.list(scope, "validated", Number.MAX_SAFE_INTEGER).items).toEqual([]);
		expect(service.questions.list(scope, "cancelled", Number.MAX_SAFE_INTEGER).items[0]?.id).toBe(
			question.id,
		);
		expect(cancelled.events.map(({ kind }) => kind)).toEqual(["follow_up", "cancel"]);
		expect(service.questions.pending(scope).map(({ event }) => event.id)).toEqual([cancel]);
		expect(() =>
			service.questions.userEvent(scope, question.id, randomUUID(), cancelled.lifecycle, {
				kind: "validate",
				body: "Oui",
			}),
		).toThrow("invalid_state");
		expect(service.questions.ack(scope, question.id, cancel)).toBe(true);
		const reopen = randomUUID();
		const pending = service.questions.userEvent(scope, question.id, reopen, cancelled.lifecycle, {
			kind: "reopen",
		});
		expect(pending.status).toBe("pending");
		expect(pending.events.map(({ kind }) => kind)).toEqual(["follow_up", "cancel", "reopen"]);
		expect(service.questions.list(scope, false, Number.MAX_SAFE_INTEGER).pending).toBe(1);
		expect(service.questions.pending(scope).map(({ event }) => event.id)).toEqual([reopen]);
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});
