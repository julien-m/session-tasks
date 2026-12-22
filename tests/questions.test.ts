/** Exercises the persisted question lifecycle, retries and scope boundaries on Node SQLite. */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { taskHook } from "../src/hook.ts";
import { QuestionRepository } from "../src/question-repository.ts";
import { startQuestionSignals } from "../src/question-signal.ts";
import {
	CHAT_ANSWER_PROMPT_LIMIT,
	formatQuestionTitle,
	questionAutoDelayMs,
	questionChatAnswer,
	questionInput,
	questionManagement,
	questionWake,
} from "../src/questions-contract.ts";
import { openDatabase, TaskRepository } from "../src/repository.ts";
import { TaskService } from "../src/task-service.ts";

test("uses the saved question number and normalizes a matching prefix", () => {
	expect(formatQuestionTitle({ position: 85, title: "Libellé des exports" })).toBe(
		"Q85 · Libellé des exports",
	);
	expect(formatQuestionTitle({ position: 85, title: "Q 85 - Libellé des exports" })).toBe(
		"Q85 · Libellé des exports",
	);
	expect(formatQuestionTitle({ position: 85, title: "Q850 · Décision liée" })).toBe(
		"Q85 · Q850 · Décision liée",
	);
});

test("requires a selectable recommendation on decision creation and edit", () => {
	const title = "Autoriser la migration ?";
	const options = [{ label: "Reporter" }, { label: "Lancer sur la copie" }];
	const recommendation = { option: options.length, reason: "La copie permet de vérifier le résultat." };
	const decision = { title, options, recommendation };
	const missingInformation = "Référence attribuée par le client";
	const information = { title: "Quelle référence ?", options: [], missingInformation };
	for (const question of [
		{ title, context: "Je recommande de reporter.", options: [] },
		{ title, options },
		{ ...decision, recommendation: { ...recommendation, option: options.length + 1 } },
		{ ...decision, recommendation: { ...recommendation, reason: " " } },
		{ ...decision, missingInformation },
		{ ...information, missingInformation: " " },
		{ ...information, recommendation },
		{ ...information, autoValidation: { category: "label", reason: "Titre" } },
	]) {
		expect(questionInput.safeParse(question).success).toBe(false);
		expect(questionManagement.safeParse({ kind: "edit", question }).success).toBe(false);
	}
	for (const question of [decision, information]) {
		expect(questionInput.parse(question)).toEqual(question);
		expect(questionManagement.parse({ kind: "edit", question })).toMatchObject({ question });
	}
});

test("resubmitting the same missing fact preserves the saved revision", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const scope = service.bind(randomUUID());
		const question = questionInput.parse({
			title: "Quelle référence ?",
			options: [],
			missingInformation: "Référence client",
		});
		const saved = service.questions.add(scope, randomUUID(), question);
		const edit = questionManagement.parse({ kind: "edit", question });
		expect(service.questions.manage(scope, saved.id, saved.revision ?? 0, saved.lifecycle, edit)).toEqual(
			saved,
		);
		expect(service.questions.changes(scope, saved.id, Number.MAX_SAFE_INTEGER).items).toHaveLength(0);
	} finally {
		db.close();
	}
});

test("saves any recommended choice in the opted-in chat and retains it for review", () => {
	const db = openDatabase(":memory:");
	try {
		const repository = new TaskRepository(db);
		const service = new TaskService(repository);
		let now = Date.now();
		const questionStore = new QuestionRepository(
			db,
			(scope) => repository.assertScope(scope),
			(action) => repository.write(action),
			() => now,
		);
		const scope = service.bind(randomUUID());
		const other = service.bind(randomUUID());
		const input = questionInput.parse({
			title: "Quel libellé pour le titre des exports ?",
			options: [{ label: "Exports" }, { label: "Fichiers exportés" }],
			recommendation: { option: 2, reason: "Le libellé décrit le contenu de la liste." },
			autoValidation: { category: "label", reason: "Seul le texte du titre change." },
		});
		const existing = questionStore.add(scope, randomUUID(), input);
		expect(existing.autoValidationDueAt).toBeUndefined();
		const legacy = questionStore.add(scope, randomUUID(), {
			...input,
			title: "Quel libellé pour la liste de démonstration ?",
			options: input.options.map((option) => ({
				...option,
				description: "Seul le libellé de la liste de démonstration change.",
			})),
		});
		// In the prior schema these cards existed before eligibility could be saved while disabled.
		db.prepare("DELETE FROM question_auto_candidate WHERE question_id=?").run(legacy.id);
		questionStore.setAutoValidation(scope, true);
		expect(questionStore.get(scope, existing.id).autoValidationDueAt).toBe(now + questionAutoDelayMs);
		expect(questionStore.get(scope, legacy.id).autoValidationDueAt).toBe(now + questionAutoDelayMs);
		questionStore.savePanelFilter(scope, "automatic");
		expect(questionStore.readPanelFilter(scope)).toBe("automatic");
		expect(questionStore.readPanelFilter(other)).toBe("all");
		expect(questionStore.autoValidationEnabled(other)).toBe(false);
		const otherQuestion = questionStore.add(other, randomUUID(), input);
		const manualInput = { ...input, autoValidation: undefined };
		const sensitive = questionStore.add(scope, randomUUID(), {
			...manualInput,
			title: "Qui peut exporter les documents ?",
		});
		const misclassified = questionStore.add(scope, randomUUID(), {
			...input,
			title: "Quel libellé pour le choix des droits de suppression ?",
		});
		const free = questionStore.add(
			scope,
			randomUUID(),
			questionInput.parse({
				title: "Quelle est la référence du dossier ?",
				options: [],
				missingInformation: "Référence du dossier",
			}),
		);

		const scheduled = questionStore.add(scope, randomUUID(), input);
		expect(scheduled.autoValidationDueAt).toBe(now + questionAutoDelayMs);
		const overridden = questionStore.add(scope, randomUUID(), input);
		questionStore.userEvent(scope, overridden.id, randomUUID(), overridden.lifecycle, {
			kind: "validate",
			option: 1,
		});
		const discussed = questionStore.add(scope, randomUUID(), input);
		questionStore.userEvent(scope, discussed.id, randomUUID(), discussed.lifecycle, {
			kind: "follow_up",
			body: "Quel impact sur le filtre ?",
		});
		const deferred = questionStore.add(scope, randomUUID(), input);
		questionStore.deferAutoValidation(scope, deferred.id, deferred.lifecycle);
		const edited = questionStore.add(scope, randomUUID(), input);
		questionStore.manage(scope, edited.id, 0, edited.lifecycle, {
			kind: "edit",
			question: { ...input, context: "Question mise à jour." },
		});
		now += questionAutoDelayMs - 1;
		questionStore.settleDueAutoValidations();
		expect(questionStore.get(scope, scheduled.id).status).toBe("pending");
		now++;
		questionStore.settleDueAutoValidations();
		questionStore.settleDueAutoValidations();
		const answer = questionStore.get(scope, scheduled.id);
		expect(answer).toMatchObject({
			status: "validated",
			automatic: true,
			decision: { kind: "validate", automatic: true, option: 2, body: null },
			events: [{ kind: "validate", automatic: true }],
		});
		expect(questionStore.list(scope, "automatic", Number.MAX_SAFE_INTEGER).items.map(({ id }) => id)).toEqual(
			[scheduled.id, misclassified.id, sensitive.id, legacy.id, existing.id],
		);
		expect(questionStore.list(scope, "manual", Number.MAX_SAFE_INTEGER).items.map(({ id }) => id)).toEqual([
			overridden.id,
		]);
		for (const { id } of [free, discussed, deferred, edited]) {
			expect(questionStore.get(scope, id)).toMatchObject({ status: "pending", decision: null });
		}
		expect(questionStore.get(other, otherQuestion.id).status).toBe("pending");
		const firstPage = questionStore.pendingPage(scope, true);
		const nextPage =
			firstPage.nextAfter === null ? [] : questionStore.pendingPage(scope, true, firstPage.nextAfter).pending;
		const automaticUpdate = [...firstPage.pending, ...nextPage].find(
			({ question }) => question.id === sensitive.id,
		);
		expect(automaticUpdate?.event).toMatchObject({ automatic: true, option: 2 });
		if (!automaticUpdate) throw new Error("Missing automatic decision");
		questionStore.ack(scope, sensitive.id, automaticUpdate.event.id);
		expect(questionStore.list(scope, "automatic", Number.MAX_SAFE_INTEGER).items).toContainEqual(
			expect.objectContaining({ id: sensitive.id, automatic: true }),
		);
		const reopened = questionStore.userEvent(scope, scheduled.id, randomUUID(), answer.lifecycle, {
			kind: "reopen",
		});
		expect(reopened.status).toBe("pending");
		expect(reopened.events[0]).toMatchObject({ automatic: true });
		questionStore.userEvent(scope, scheduled.id, randomUUID(), reopened.lifecycle, {
			kind: "validate",
			option: 1,
		});
		expect(questionStore.get(scope, scheduled.id).decision?.automatic).toBeUndefined();
		const disabled = questionStore.add(scope, randomUUID(), input);
		questionStore.setAutoValidation(scope, false);
		now += questionAutoDelayMs;
		questionStore.settleDueAutoValidations();
		expect(questionStore.get(scope, disabled.id)).toMatchObject({ status: "pending", decision: null });
		questionStore.setAutoValidation(scope, true);
		expect(questionStore.get(scope, disabled.id).autoValidationDueAt).toBe(now + questionAutoDelayMs);
		expect(questionStore.get(scope, deferred.id).autoValidationDueAt).toBeUndefined();
		now += questionAutoDelayMs;
		questionStore.settleDueAutoValidations();
		expect(questionStore.get(scope, disabled.id)).toMatchObject({ status: "validated", automatic: true });
		const nearDeadline = questionStore.add(scope, randomUUID(), input);
		const unanswered = questionStore.add(scope, randomUUID(), input);
		const turnId = randomUUID();
		const prompt = "Je choisis « Exports » pour la première question.";
		now += questionAutoDelayMs - 1;
		expect(questionStore.observeChatPrompt(scope, turnId, prompt)).toBe(true);
		now++;
		questionStore.settleDueAutoValidations();
		expect(questionStore.get(scope, nearDeadline.id).status).toBe("pending");
		expect(
			questionStore.recordChatAnswer(scope, nearDeadline.id, {
				kind: "validate",
				turnId,
				prompt,
				quote: prompt,
				option: 1,
				lifecycle: nearDeadline.lifecycle,
			}).decision,
		).toMatchObject({ option: 1 });
		questionStore.finishAutoValidationHold(scope, randomUUID());
		questionStore.settleDueAutoValidations();
		expect(questionStore.get(scope, unanswered.id).status).toBe("pending");
		questionStore.finishAutoValidationHold(scope, turnId);
		questionStore.settleDueAutoValidations();
		expect(questionStore.get(scope, unanswered.id).decision).toMatchObject({ automatic: true, option: 2 });
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});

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
		expect(JSON.stringify(wake)).toContain("session_tasks_question_validate_follow_up");
		expect(JSON.stringify(wake)).toContain("Save the clarification only in the question");
		expect(JSON.stringify(wake)).toContain(
			"Do not post chat progress, a duplicate answer, or a confirmation",
		);
		expect(JSON.stringify(wake)).not.toContain("Et pour les exports");
		const ordinaryPrompt = taskHook(agent, {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			turn_id: randomUUID(),
			prompt: "Peux-tu expliquer la pagination ici dans le chat ?",
		});
		expect(JSON.stringify(ordinaryPrompt)).toContain(
			"If the current human chat prompt asks for a clarification, answer that prompt in chat",
		);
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

		const decisionMessage = randomUUID();
		const quote = "Je choisis le curseur.";
		panel.questions.userEvent(scope, questionId, decisionMessage, question.lifecycle, {
			kind: "follow_up",
			body: quote,
		});
		const answer = {
			followUpId: decisionMessage,
			lifecycle: question.lifecycle,
			revision: 0,
			option: 1,
			quote,
		};
		expect(() =>
			agent.questions.validateFollowUp(scope, questionId, { ...answer, quote: "Choix inventé." }),
		).toThrow("invalid_context");
		expect(() =>
			agent.questions.validateFollowUp(scope, questionId, {
				...answer,
				followUpId: followUp,
				quote: "exports",
			}),
		).toThrow("conflict");
		const validated = agent.questions.validateFollowUp(scope, questionId, answer);
		expect(validated.status).toBe("validated");
		expect(agent.questions.validateFollowUp(scope, questionId, answer)).toEqual(validated);
		expect(validated.decision?.id).toBeTruthy();
		expect(panel.questions.list(scope, true, Number.MAX_SAFE_INTEGER).pending).toBe(0);
		expect(agent.questions.pending(scope)).toMatchObject([
			{ event: { kind: "validate", option: 1, body: quote } },
		]);
		const resume = () =>
			JSON.stringify(
				taskHook(agent, { hook_event_name: "SessionStart", session_id: session, source: "resume" }),
			);
		expect(resume()).toContain("session_tasks_question_pending");
		expect(agent.questions.pending(scope)[0]?.event.id).toBe(validated.decision?.id);
		expect(agent.questions.ack(scope, questionId, validated.decision?.id ?? "")).toBe(true);
		expect(resume()).not.toContain("session_tasks_question_pending");
		const reopen = randomUUID();
		const reopened = panel.questions.userEvent(scope, questionId, reopen, validated.lifecycle, {
			kind: "reopen",
		});
		expect(reopened.events.map((event) => event.kind)).toEqual([
			"follow_up",
			"reply",
			"follow_up",
			"validate",
			"reopen",
		]);
		expect(reopened.validated).toBe(false);
		expect(() => agent.questions.validateFollowUp(scope, questionId, answer)).toThrow("conflict");
		expect(() => agent.questions.ack(scope, questionId, validated.decision?.id ?? "")).toThrow("conflict");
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
		expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
	} finally {
		agentDb.close();
		db.close();
		rmSync(folder, { recursive: true, force: true });
	}
});

test("paginates unread validations in the owner board without marking them read", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const q = service.questions;
		const owner = service.bind(randomUUID());
		const other = service.bind(randomUUID());
		const card = questionInput.parse({
			title: "Quel titre ?",
			options: [],
			missingInformation: "Titre fourni par le client",
		});
		const addValidation = (scope: string) => {
			const question = q.add(scope, randomUUID(), card);
			const eventId = randomUUID();
			q.userEvent(scope, question.id, eventId, question.lifecycle, { kind: "validate", body: "Exports" });
			return eventId;
		};
		const originalEvents = Array.from({ length: 7 }, () => addValidation(owner));
		const otherEvent = addValidation(other);
		const first = q.pendingPage(owner, true);
		expect(first.pending.map(({ event }) => event.id)).toEqual(originalEvents.slice(0, 5));
		expect(first.nextAfter).toBe(first.pending.at(-1)?.event.position);
		const second = q.pendingPage(owner, true, first.nextAfter ?? undefined);
		expect(second.pending.map(({ event }) => event.id)).toEqual(originalEvents.slice(5));
		expect(second.nextAfter).toBeNull();
		expect(q.pendingPage(owner, true)).toEqual(first);
		expect(q.pendingPage(other, true).pending.map(({ event }) => event.id)).toEqual([otherEvent]);
	} finally {
		db.close();
	}
});

test("sends one wake for an owner without acknowledging its validations", async () => {
	vi.useFakeTimers();
	const db = openDatabase(":memory:");
	const service = new TaskService(new TaskRepository(db));
	const q = service.questions;
	const ownerThread = randomUUID();
	const owner = service.bind(ownerThread);
	const source = service.bind(randomUUID());
	const turnId = randomUUID();
	const prompt = "Je choisis le nouveau titre";
	const card = questionInput.parse({
		title: "Quel titre ?",
		options: [],
		missingInformation: "Titre fourni par le client",
	});
	const initial = [q.add(owner, randomUUID(), card), q.add(owner, randomUUID(), card)];
	for (let index = 0; index < 5; index++) {
		const older = q.add(owner, randomUUID(), card);
		q.userEvent(owner, older.id, randomUUID(), older.lifecycle, { kind: "follow_up", body: "Quel impact ?" });
	}
	q.observeChatPrompt(source, turnId, prompt);
	for (const { id, lifecycle } of initial)
		q.recordChatAnswer(owner, id, { kind: "validate", turnId, prompt, quote: prompt, lifecycle }, source);
	const send = vi.fn(async () => true);
	const stop = startQuestionSignals(db, { host: "codex" }, send);
	const stopSecond = startQuestionSignals(db, { host: "codex" }, send);
	try {
		await vi.advanceTimersByTimeAsync(2000);
		expect(send).toHaveBeenCalledOnce();
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ threadId: ownerThread, scope: owner }));
		expect(q.pending(owner).every(({ event }) => event.kind === "follow_up")).toBe(true);
		const unread = q.pending(owner, true);
		expect(unread).toHaveLength(2);
		expect(q.pending(source)).toHaveLength(0);
		for (const { event, question } of unread) expect(q.ack(owner, question.id, event.id)).toBe(true);
		expect(q.pending(owner, true)).toEqual([]);
	} finally {
		stop();
		stopSecond();
		db.close();
		vi.useRealTimers();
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
			prompt: `${prompt}\n`,
		});
		expect(JSON.stringify(context)).toContain("Before asking any question that expects the user to answer");
		expect(JSON.stringify(context)).toContain("write one short narrative paragraph");
		expect(JSON.stringify(context)).toContain("show the title in bold, then the same paragraph");
		expect(JSON.stringify(context)).toContain("session_tasks_question_record_chat");
		expect(JSON.stringify(context)).toContain("before replying in chat or acting on the decision");
		expect(JSON.stringify(context)).toContain("check that each targeted answer was saved");
		expect(JSON.stringify(context)).toContain("use each saved recommendedOption");
		expect(JSON.stringify(context)).toContain("Do not put the answer in Notes");
		expect(JSON.stringify(context)).not.toContain(prompt);
		const edited = service.questions.manage(scope, first.id, first.revision ?? 0, first.lifecycle, {
			kind: "edit",
			question: { ...input, context: "Choix de pagination pour les exports." },
		});
		expect(edited).toMatchObject({ status: "pending", decision: null });
		expect(service.questions.list(scope, "pending", Number.MAX_SAFE_INTEGER).pending).toBe(2);
		const answer = questionChatAnswer.parse({
			turnId: turn,
			prompt,
			quote: "je choisis Page",
			kind: "validate",
			option: 2,
			lifecycle: edited.lifecycle,
			revision: edited.revision,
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
		expect(service.questions.list(scope, "pending", Number.MAX_SAFE_INTEGER).pending).toBe(1);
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
		expect(service.questions.list(scope, "pending", Number.MAX_SAFE_INTEGER).pending).toBe(1);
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
		expect(JSON.stringify(appTurn)).toContain("pass the already identified owner as targetScope");
		expect(JSON.stringify(appTurn)).toContain("session_tasks_question_pending");
		expect(() => service.questions.recordChatAnswer(scope, second.id, clarification)).toThrow(
			"invalid_context",
		);
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("validates a new question and a known question in another chat from one human turn", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const session = randomUUID();
		const source = service.bind(session);
		const owner = service.bind(randomUUID());
		const turnId = randomUUID();
		const prompt = "Valide les choix recommandés des deux fiches de test identifiées.";
		const hook = taskHook(service, {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			turn_id: turnId,
			prompt,
		});
		expect(JSON.stringify(hook)).toContain("receipt for turn");
		const card = questionInput.parse({
			title: "Quel titre pour la liste de test ?",
			options: [{ label: "Liste" }, { label: "Fichiers" }],
			recommendation: { option: 2, reason: "Ce titre décrit la liste." },
		});
		const local = service.questions.add(source, randomUUID(), card);
		const remote = service.questions.add(owner, randomUUID(), card);
		const input = questionChatAnswer.parse({
			turnId,
			prompt,
			quote: prompt,
			kind: "validate",
			option: 2,
			lifecycle: 0,
		});
		expect(service.questions.recordChatAnswer(source, local.id, input).status).toBe("validated");
		expect(() => service.questions.recordChatAnswer(owner, remote.id, input)).toThrow("invalid_context");
		expect(service.questions.recordChatAnswer(owner, remote.id, input, source).status).toBe("validated");
		expect(service.questions.get(owner, remote.id).decision?.option).toBe(2);

		const batch = service.questions.add(owner, randomUUID(), card);
		expect(
			service.questions.recordChatBatch(
				owner,
				{
					turnId,
					prompt,
					quote: prompt,
					option: 2,
					allPending: false,
					targets: [{ questionId: batch.id, lifecycle: 0, revision: 0 }],
				},
				source,
			).applied,
		).toBe(true);
	} finally {
		db.close();
	}
});

test("keeps both human messages of one turn verifiable on the owning board", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const session = randomUUID();
		const source = service.bind(session);
		const owner = service.bind(randomUUID());
		const turnId = randomUUID();
		const observe = (prompt: string, turn_id = turnId) =>
			taskHook(service, { hook_event_name: "UserPromptSubmit", session_id: session, turn_id, prompt });
		const card = questionInput.parse({
			title: "Quel titre ?",
			options: [{ label: "Liste" }, { label: "Fichiers" }],
			recommendation: { option: 1, reason: "Le libellé est court." },
		});
		const first = service.questions.add(owner, randomUUID(), card);
		const second = service.questions.add(owner, randomUUID(), card);
		const firstMessage = "Pour le premier titre, choisis Liste et explique-moi la deuxième fiche.";
		const secondMessage = "Pour la deuxième fiche, je choisis Fichiers.";
		observe(firstMessage);
		observe(secondMessage);
		observe(secondMessage);
		const oversized = "x".repeat(CHAT_ANSWER_PROMPT_LIMIT + 1);
		expect(JSON.stringify(observe(oversized))).not.toContain("Questions receipt for turn");
		const batch = {
			turnId,
			prompt: firstMessage,
			quote: "choisis Liste",
			option: 1,
			allPending: false,
			targets: [{ questionId: first.id, lifecycle: first.lifecycle, revision: first.revision ?? 0 }],
		};
		const reply = questionChatAnswer.parse({
			turnId,
			prompt: firstMessage,
			quote: "explique-moi la deuxième fiche",
			kind: "follow_up",
			lifecycle: second.lifecycle,
		});
		const choice = questionChatAnswer.parse({
			turnId,
			prompt: secondMessage,
			quote: "je choisis Fichiers",
			kind: "validate",
			option: 2,
			lifecycle: second.lifecycle,
		});
		const result = service.questions.recordChatBatch(owner, batch, source);
		expect(result.applied).toBe(true);
		expect(service.questions.recordChatBatch(owner, batch, source)).toEqual(result);
		expect(service.questions.recordChatAnswer(owner, second.id, reply, source).status).toBe("pending");
		const saved = service.questions.recordChatAnswer(owner, second.id, choice, source);
		expect(saved.events.map(({ kind }) => kind)).toEqual(["follow_up", "validate"]);
		expect(saved.decision?.option).toBe(2);
		expect(service.questions.recordChatAnswer(owner, second.id, choice, source)).toEqual(saved);
		expect(() =>
			service.questions.recordChatAnswer(owner, second.id, { ...choice, prompt: choice.quote }, source),
		).toThrow("invalid_context");
		expect(() => service.questions.recordChatAnswer(owner, second.id, choice, owner)).toThrow(
			"invalid_context",
		);
		observe(oversized, randomUUID());
		expect(() => service.questions.recordChatBatch(owner, batch, source)).toThrow("invalid_context");
		expect(() => service.questions.recordChatAnswer(owner, second.id, choice, source)).toThrow(
			"invalid_context",
		);
	} finally {
		db.close();
	}
});

function legacyChatEventId(scope: string, turnId: string, questionId: string): string {
	const hash = createHash("sha256")
		.update(JSON.stringify([scope, turnId, questionId]))
		.digest("hex");
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

test("migrates active receipts without dropping the existing fingerprint", () => {
	const folder = mkdtempSync(join(tmpdir(), "session-tasks-question-receipts-"));
	const path = join(folder, "test.sqlite");
	try {
		const scope = randomUUID();
		const turnId = randomUUID();
		const questionId = randomUUID();
		const quote = "le libellé Liste";
		const prompt = `Explique-moi ${quote}.`;
		const digest = createHash("sha256").update(prompt).digest("hex");
		const legacyId = legacyChatEventId(scope, turnId, questionId);
		const initial = openDatabase(path);
		try {
			initial.exec(`DROP TABLE question_chat_prompt;
				CREATE TABLE question_chat_prompt (
					scope TEXT NOT NULL PRIMARY KEY REFERENCES board(scope) ON DELETE CASCADE,
					turn_id TEXT NOT NULL CHECK(length(CAST(turn_id AS BLOB)) BETWEEN 1 AND 256),
					digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*')
				) STRICT;
				PRAGMA user_version=3;`);
			initial.prepare("INSERT INTO board VALUES (?,?)").run(randomUUID(), scope);
			initial.prepare("INSERT INTO question_chat_prompt VALUES (?,?,?)").run(scope, turnId, digest);
			const service = new TaskService(new TaskRepository(initial));
			const card = service.questions.add(
				scope,
				questionId,
				questionInput.parse({
					title: "Quel titre ?",
					options: [],
					missingInformation: "Titre fourni par le client",
				}),
			);
			service.questions.userEvent(scope, questionId, legacyId, card.lifecycle, {
				kind: "follow_up",
				body: quote,
			});
		} finally {
			initial.close();
		}
		const db = new DatabaseSync(path);
		const migrated = openDatabase(path);
		try {
			const service = new TaskService(new TaskRepository(migrated));
			const card = service.questions.get(scope, questionId);
			const next = `Et dans le menu, explique-moi ${quote}.`;
			service.questions.observeChatPrompt(scope, turnId, next);
			expect(
				db.prepare("SELECT count(*) AS count FROM question_chat_prompt WHERE scope=?").get(scope)?.count,
			).toBe(2);
			const reply = { turnId, prompt, quote, kind: "follow_up" as const, lifecycle: card.lifecycle };
			expect(service.questions.recordChatAnswer(scope, card.id, reply).events.map(({ id }) => id)).toEqual([
				legacyId,
			]);
			const second = service.questions.recordChatAnswer(scope, card.id, { ...reply, prompt: next });
			expect(second.events).toHaveLength(2);
			expect(second.events[1]?.id).not.toBe(legacyId);
			expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
			expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		} finally {
			migrated.close();
			db.close();
		}
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("repairs an incomplete v4 receipt table and preserves existing receipts and decisions", () => {
	const folder = mkdtempSync(join(tmpdir(), "session-tasks-incomplete-v4-"));
	const path = join(folder, "test.sqlite");
	try {
		const initial = openDatabase(path);
		const service = new TaskService(new TaskRepository(initial));
		const source = service.bind(randomUUID());
		const owner = service.bind(randomUUID());
		const turnId = randomUUID();
		const prompt = "Utilise ce libellé pour la fiche.";
		const input = questionInput.parse({
			title: "Quel libellé ?",
			options: [],
			missingInformation: "Libellé officiel",
		});
		const previous = service.questions.add(owner, randomUUID(), input);
		const saved = service.questions.userEvent(
			owner,
			previous.id,
			legacyChatEventId(source, turnId, previous.id),
			previous.lifecycle,
			{
				kind: "validate",
				body: prompt,
			},
		);
		const pending = service.questions.add(owner, randomUUID(), input);
		const clarification = service.questions.add(owner, randomUUID(), input);
		const existingReply = service.questions.userEvent(
			owner,
			clarification.id,
			legacyChatEventId(source, turnId, clarification.id),
			clarification.lifecycle,
			{
				kind: "follow_up",
				body: prompt,
			},
		);
		const nextPrompt = `Correction du menu : ${prompt}`;
		try {
			service.questions.observeChatPrompt(source, turnId, prompt);
			initial.exec("ALTER TABLE question_chat_prompt DROP COLUMN legacy");
			expect(initial.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
		} finally {
			initial.close();
		}
		const decisions: string[] = [];
		for (let open = 0; open < 2; open++) {
			const db = openDatabase(path);
			try {
				const questions = new TaskService(new TaskRepository(db)).questions;
				expect(questions.get(owner, previous.id)).toEqual(saved);
				const answer = {
					turnId,
					prompt,
					quote: prompt,
					kind: "validate" as const,
					lifecycle: previous.lifecycle,
				};
				expect(questions.recordChatAnswer(owner, previous.id, answer, source)).toEqual(saved);
				const followUp = { ...answer, kind: "follow_up" as const, lifecycle: clarification.lifecycle };
				if (open === 0) {
					expect(questions.recordChatAnswer(owner, clarification.id, followUp, source)).toEqual(
						existingReply,
					);
					questions.observeChatPrompt(source, turnId, nextPrompt);
				}
				const distinctReply = questions.recordChatAnswer(
					owner,
					clarification.id,
					{ ...followUp, prompt: nextPrompt },
					source,
				);
				expect(distinctReply.events).toHaveLength(2);
				expect(distinctReply.events[0]).toEqual(existingReply.events[0]);
				expect(distinctReply.events[1]?.id).not.toBe(existingReply.events[0]?.id);
				const result = questions.recordChatAnswer(
					owner,
					pending.id,
					{
						turnId,
						prompt,
						quote: prompt,
						kind: "validate",
						lifecycle: pending.lifecycle,
					},
					source,
				);
				expect(result.status).toBe("validated");
				expect(result.events).toHaveLength(1);
				expect(
					db.prepare("SELECT legacy FROM question_chat_prompt WHERE scope=? ORDER BY legacy").all(source),
				).toEqual([{ legacy: 0 }, { legacy: 1 }]);
				expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
				expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
				decisions.push(result.decision?.id ?? "");
			} finally {
				db.close();
			}
		}
		expect(decisions[0]).toBeTruthy();
		expect(decisions[1]).toBe(decisions[0]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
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
		expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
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

test("validates an exact chat batch atomically and names missing choices without a partial write", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const session = randomUUID();
		const scope = service.bind(session);
		const other = service.bind(randomUUID());
		const items = ["Accepter les exports ?", "Garder la mise en page ?", "Quel fuseau ?"].map(
			(title, index) =>
				service.questions.add(
					scope,
					randomUUID(),
					questionInput.parse({
						title,
						options: index === 2 ? [] : [{ label: "Oui" }, { label: "Non" }],
						...(index < 2
							? { recommendation: { option: 1, reason: "Conserve le comportement." } }
							: { missingInformation: "Fuseau local du client" }),
					}),
				),
		);
		const [first, second, free] = items;
		if (!first || !second || !free) throw new Error("Missing test questions");
		const turnId = randomUUID();
		const prompt = "Mets A pour chaque question.";
		const nextTurn = () =>
			taskHook(service, {
				hook_event_name: "UserPromptSubmit",
				session_id: session,
				turn_id: turnId,
				prompt: `${prompt}\n`,
			});
		expect(JSON.stringify(nextTurn())).toContain("session_tasks_question_answer_batch");
		const input = {
			turnId,
			prompt,
			quote: prompt,
			option: 1,
			allPending: true,
			targets: items.map(({ id, lifecycle }) => ({ questionId: id, lifecycle, revision: 0 })),
		};
		expect(() => service.questions.recordChatBatch(other, input)).toThrow("invalid_context");
		expect(() =>
			service.questions.recordChatBatch(scope, { ...input, prompt: "Invented", quote: "Invented" }),
		).toThrow("invalid_context");
		expect(service.questions.recordChatBatch(scope, input)).toEqual({
			applied: false,
			conflicts: [{ questionId: free.id, title: free.title, reason: "missing_choice" }],
		});
		expect(service.questions.pending(scope)).toEqual([]);
		expect(service.questions.list(scope, "pending", Number.MAX_SAFE_INTEGER).pending).toBe(3);

		const shortened = { ...input, targets: input.targets.filter(({ questionId }) => questionId !== free.id) };
		expect(service.questions.recordChatBatch(scope, shortened)).toEqual({
			applied: false,
			conflicts: [{ questionId: free.id, title: free.title, reason: "new_pending_question" }],
		});
		const freeAnswered = service.questions.recordChatAnswer(scope, free.id, {
			kind: "validate",
			turnId,
			prompt,
			quote: prompt,
			lifecycle: free.lifecycle,
			revision: 0,
		});
		const single = { ...input, targets: input.targets.filter(({ questionId }) => questionId === free.id) };
		expect(service.questions.recordChatBatch(scope, single)).toMatchObject({ applied: false });
		service.questions.userEvent(scope, free.id, randomUUID(), freeAnswered.lifecycle, { kind: "reopen" });
		const subsetPrompt = "Mets A pour les deux premières questions.";
		const subset = {
			...shortened,
			turnId: randomUUID(),
			prompt: subsetPrompt,
			quote: subsetPrompt,
			allPending: false,
		};
		taskHook(service, {
			hook_event_name: "UserPromptSubmit",
			session_id: session,
			turn_id: subset.turnId,
			prompt: subsetPrompt,
		});
		const edited = service.questions.manage(scope, first.id, 0, first.lifecycle, {
			kind: "edit",
			question: {
				title: "Exports attendus ?",
				options: [{ label: "Oui" }],
				recommendation: { option: 1, reason: "Test" },
			},
		});
		expect(service.questions.recordChatBatch(scope, subset)).toMatchObject({
			applied: false,
			conflicts: [{ questionId: edited.id, reason: "conflict" }],
		});
		subset.targets = subset.targets.map((target) =>
			target.questionId === edited.id ? { ...target, revision: edited.revision ?? 0 } : target,
		);
		const done = service.questions.recordChatBatch(scope, subset);
		expect(done).toMatchObject({
			applied: true,
			questions: items.slice(0, 2).map(({ id }) => ({ questionId: id, optionLabel: "Oui" })),
		});
		expect(service.questions.recordChatBatch(scope, subset)).toEqual(done);
		expect(
			service.questions.recordChatBatch(scope, { ...subset, targets: subset.targets.slice(0, 1) }),
		).toMatchObject({ applied: false });
		expect(
			service.questions.recordChatBatch(scope, { ...subset, targets: [...subset.targets].reverse() }),
		).toMatchObject({ applied: true });
		expect(service.questions.get(scope, first.id).events).toHaveLength(1);
		expect(service.questions.get(scope, second.id).events).toHaveLength(1);
		expect(service.questions.get(scope, free.id).status).toBe("pending");
	} finally {
		db.close();
	}
});

test("preserves question content, decisions and discussion through edits and recoverable removal", () => {
	const db = openDatabase(":memory:");
	try {
		const service = new TaskService(new TaskRepository(db));
		const scope = service.bind(randomUUID());
		const other = service.bind(randomUUID());
		const id = randomUUID();
		const draft = questionInput.parse({
			title: "Quelle page ?",
			options: [{ label: "Curseur" }],
			recommendation: { option: 1, reason: "Stable." },
		});
		const original = service.questions.add(scope, id, draft);
		service.questions.userEvent(scope, id, randomUUID(), 0, { kind: "follow_up", body: "Quel impact ?" });
		expect(() => service.questions.manage(other, id, 0, 0, { kind: "archive" })).toThrow("not_found");
		const revised = service.questions.manage(scope, id, 0, original.lifecycle, {
			kind: "edit",
			question: { ...draft, title: "Comment paginer ?" },
		});
		expect(revised).toMatchObject({ revision: 1, events: [{ kind: "follow_up", body: "Quel impact ?" }] });
		// A connection running the old plugin does not include the new revision column.
		const legacyWrite = () =>
			db
				.prepare(`INSERT INTO question_event
			(id,question_id,kind,body,option,created_at) VALUES (?,?,'validate',NULL,1,?)`)
				.run(randomUUID(), id, Date.now());
		expect(legacyWrite).toThrow("stale question revision");
		expect(service.questions.changes(scope, id, Number.MAX_SAFE_INTEGER)).toMatchObject({
			items: [{ kind: "edit", previous: draft }],
		});
		expect(() =>
			service.questions.userEvent(scope, id, randomUUID(), 0, { kind: "validate", option: 1 }),
		).toThrow("conflict");
		const validated = service.questions.userEvent(
			scope,
			id,
			randomUUID(),
			0,
			{ kind: "validate", option: 1 },
			revised.revision,
		);
		const removed = service.questions.manage(scope, id, revised.revision ?? 0, validated.lifecycle, {
			kind: "archive",
		});
		expect(removed).toMatchObject({ decision: validated.decision, status: "validated", archived: true });
		expect(service.questions.list(scope, "validated", Number.MAX_SAFE_INTEGER).items).toEqual([]);
		expect(service.questions.list(scope, "pending", Number.MAX_SAFE_INTEGER, true).items).toMatchObject([
			{ id, archived: true },
		]);
		expect(service.questions.pending(scope)).toEqual([]);
		const restored = service.questions.manage(scope, id, removed.revision ?? 0, removed.lifecycle, {
			kind: "restore",
		});
		expect(restored.archived).toBeUndefined();
		expect(restored.decision).toEqual(validated.decision);
		const reopened = service.questions.manage(scope, id, restored.revision ?? 0, restored.lifecycle, {
			kind: "reopen",
			eventId: randomUUID(),
		});
		expect(() =>
			service.questions.manage(scope, id, reopened.revision ?? 0, reopened.lifecycle, {
				kind: "edit",
				question: { ...draft, options: [{ label: "Autre" }] },
			}),
		).toThrow("conflict");
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});
