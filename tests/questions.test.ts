/** Exercises the persisted question lifecycle, retries and scope boundaries on Node SQLite. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { taskHook } from "../src/hook.ts";
import { questionInput, questionWake } from "../src/questions-contract.ts";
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
