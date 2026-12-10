/** Scoped SQLite operations for immutable questions, discussions, and decisions. */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { TaskError } from "./contract.ts";
import {
	CHAT_ANSWER_PROMPT_LIMIT,
	type QuestionDetail,
	type QuestionEvent,
	type QuestionFilter,
	type QuestionPage,
	type QuestionStatus,
	type QuestionSummary,
	type questionChatAnswer,
	type questionInput,
	type questionMutation,
} from "./questions-contract.ts";

const PAGE_SIZE = 30;
const columns = "id, position, title, created_at AS createdAt, lifecycle, validated, status";
const eventColumns = "id, position, kind, body, option, reply_to AS replyTo, created_at AS at";
export const pendingQuestionEvents = `SELECT e.position, e.id, q.id AS questionId, e.kind
FROM question q JOIN question_event e ON e.question_id=q.id
WHERE q.scope=? AND e.read_at IS NULL AND e.kind IN ('follow_up','validate','reopen','cancel')
AND (e.kind='follow_up' OR e.position=(SELECT lifecycle FROM question_status WHERE id=q.id))`;
type SummaryRow = Omit<QuestionSummary, "validated"> & { validated: 0 | 1 };
type Input = z.output<typeof questionInput>;
type Mutation = z.output<typeof questionMutation>;

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function chatEventId(scope: string, turnId: string, questionId: string): string {
	const hash = digest(JSON.stringify([scope, turnId, questionId]));
	// UUID-compatible deterministic identity lets retries return the existing event.
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export class QuestionRepository {
	constructor(
		private readonly database: DatabaseSync,
		private readonly assertScope: (scope: string) => void,
		private readonly write: <T>(action: () => T) => T,
		private readonly now = Date.now,
	) {}

	readPanelFilter(scope: string): QuestionFilter {
		this.assertScope(scope);
		const row = this.database.prepare("SELECT filter FROM question_panel_view WHERE scope=?").get(scope) as
			| { filter: QuestionFilter }
			| undefined;
		return row?.filter ?? "all";
	}

	savePanelFilter(scope: string, filter: QuestionFilter): void {
		this.assertScope(scope);
		this.database
			.prepare(`INSERT INTO question_panel_view(scope,filter) VALUES (?,?)
			ON CONFLICT(scope) DO UPDATE SET filter=excluded.filter`)
			.run(scope, filter);
	}

	list(scope: string, status: QuestionStatus | boolean, before: number): QuestionPage {
		this.assertScope(scope);
		const selected = typeof status === "boolean" ? (status ? "validated" : "pending") : status;
		const rows = this.database
			.prepare(`SELECT ${columns} FROM question_status
			WHERE scope=? AND status=? AND position<? ORDER BY position DESC LIMIT ?`)
			.all(scope, selected, before, PAGE_SIZE + 1) as unknown as SummaryRow[];
		const pending = Number(
			this.database
				.prepare("SELECT count(*) AS total FROM question_status WHERE scope=? AND status='pending'")
				.get(scope)?.total,
		);
		return {
			items: rows.slice(0, PAGE_SIZE).map((row) => ({ ...row, validated: !!row.validated })),
			pending,
			more: rows.length > PAGE_SIZE,
		};
	}

	get(scope: string, questionId: string, before = Number.MAX_SAFE_INTEGER): QuestionDetail {
		const row = this.database
			.prepare(`SELECT ${columns}, context, recommended_option AS recommendedOption, reason
			FROM question_status WHERE id=? AND scope=?`)
			.get(questionId, scope) as
			| (SummaryRow & Pick<QuestionDetail, "context" | "recommendedOption" | "reason">)
			| undefined;
		if (!row) throw new TaskError("not_found");
		const options = this.database
			.prepare("SELECT position,label,description FROM question_option WHERE question_id=? ORDER BY position")
			.all(questionId) as unknown as QuestionDetail["options"];
		const events = this.database
			.prepare(`SELECT ${eventColumns} FROM question_event
			WHERE question_id=? AND position<? ORDER BY position DESC LIMIT ?`)
			.all(questionId, before, PAGE_SIZE + 1) as unknown as QuestionEvent[];
		return {
			...row,
			validated: !!row.validated,
			options,
			events: events.slice(0, PAGE_SIZE).reverse(),
			decision: row.validated ? this.eventAt(row.lifecycle) : null,
			more: events.length > PAGE_SIZE,
		};
	}

	add(scope: string, questionId: string, input: Input): QuestionDetail {
		this.assertScope(scope);
		return this.write(() => {
			const created = this.database
				.prepare(`INSERT INTO question
				(id,scope,title,context,recommended_option,reason,created_at) VALUES (?,?,?,?,?,?,?)
				ON CONFLICT(id) DO NOTHING`)
				.run(
					questionId,
					scope,
					input.title,
					input.context ?? null,
					input.recommendation?.option ?? null,
					input.recommendation?.reason ?? null,
					this.now(),
				).changes;
			if (created) {
				const insert = this.database.prepare(
					"INSERT INTO question_option(question_id,position,label,description) VALUES (?,?,?,?)",
				);
				for (const [index, option] of input.options.entries()) {
					insert.run(questionId, index + 1, option.label, option.description ?? null);
				}
			}
			const saved = this.get(scope, questionId);
			if (
				saved.title !== input.title ||
				saved.context !== (input.context ?? null) ||
				saved.recommendedOption !== (input.recommendation?.option ?? null) ||
				saved.reason !== (input.recommendation?.reason ?? null) ||
				saved.options.length !== input.options.length ||
				saved.options.some(
					(option, index) =>
						option.label !== input.options[index]?.label ||
						option.description !== (input.options[index]?.description ?? null),
				)
			)
				throw new TaskError("conflict");
			return saved;
		});
	}

	/** Replaces the receipt on a new human turn. No chat text is persisted here. */
	observeChatPrompt(scope: string, turnId?: string, prompt?: string): boolean {
		if (turnId && prompt?.trim() && prompt.length <= CHAT_ANSWER_PROMPT_LIMIT) {
			const stored = this.database
				.prepare(`INSERT INTO question_chat_prompt (scope,turn_id,digest)
				SELECT ?,?,? WHERE EXISTS (
					SELECT 1 FROM question_status WHERE scope=? AND status='pending'
				)
				ON CONFLICT(scope) DO UPDATE SET turn_id=excluded.turn_id,digest=excluded.digest`)
				.run(scope, turnId, digest(prompt), scope);
			if (stored.changes === 1) return true;
		}
		this.database.prepare("DELETE FROM question_chat_prompt WHERE scope=?").run(scope);
		return false;
	}

	/** Saves a verbatim reply only when the hook observed the matching user prompt. */
	recordChatAnswer(
		scope: string,
		questionId: string,
		input: z.output<typeof questionChatAnswer>,
	): QuestionDetail {
		return this.write(() => {
			const receipt = this.database
				.prepare("SELECT digest FROM question_chat_prompt WHERE scope=? AND turn_id=?")
				.get(scope, input.turnId);
			if (receipt?.digest !== digest(input.prompt) || !input.prompt.includes(input.quote)) {
				throw new TaskError("invalid_context");
			}
			const eventId = chatEventId(scope, input.turnId, questionId);
			const mutation =
				input.kind === "validate"
					? ({ kind: input.kind, option: input.option, body: input.quote } as const)
					: ({ kind: input.kind, body: input.quote } as const);
			return this.recordUserEvent(scope, questionId, eventId, input.lifecycle, mutation);
		});
	}

	userEvent(
		scope: string,
		questionId: string,
		eventId: string,
		lifecycle: number,
		input: Mutation,
	): QuestionDetail {
		return this.write(() => this.recordUserEvent(scope, questionId, eventId, lifecycle, input));
	}

	private recordUserEvent(
		scope: string,
		questionId: string,
		eventId: string,
		lifecycle: number,
		input: Mutation,
	): QuestionDetail {
		const question = this.get(scope, questionId);
		const body = "body" in input ? (input.body ?? null) : null;
		const option = "option" in input ? (input.option ?? null) : null;
		if (this.matches(questionId, eventId, input.kind, body, option, null)) return question;
		if (question.lifecycle !== lifecycle) throw new TaskError("conflict");
		if ((question.status !== "pending") !== (input.kind === "reopen")) throw new TaskError("invalid_state");
		if (option !== null && !question.options.some((item) => item.position === option))
			throw new TaskError("invalid_context");
		this.insertEvent(questionId, eventId, input.kind, body, option, null);
		if (input.kind === "cancel") {
			this.database
				.prepare(`UPDATE question_event SET read_at=max(created_at,?)
				WHERE question_id=? AND kind='follow_up' AND read_at IS NULL`)
				.run(this.now(), questionId);
		}
		return this.get(scope, questionId);
	}

	reply(scope: string, questionId: string, eventId: string, replyTo: string, body: string): QuestionDetail {
		return this.write(() => {
			this.get(scope, questionId);
			if (this.matches(questionId, eventId, "reply", body, null, replyTo)) return this.get(scope, questionId);
			const target = this.database
				.prepare("SELECT read_at FROM question_event WHERE question_id=? AND id=? AND kind='follow_up'")
				.get(questionId, replyTo);
			if (!target) throw new TaskError("not_found");
			if (target.read_at !== null) throw new TaskError("conflict");
			this.insertEvent(questionId, eventId, "reply", body, null, replyTo);
			this.markRead(questionId, replyTo);
			return this.get(scope, questionId);
		});
	}

	pending(scope: string): Array<{ event: QuestionEvent; question: QuestionDetail }> {
		this.assertScope(scope);
		const rows = this.database
			.prepare(`${pendingQuestionEvents} ORDER BY e.position LIMIT 5`)
			.all(scope) as Array<{ position: number; questionId: string }>;
		return rows.map(({ position, questionId }) => ({
			event: this.eventAt(position),
			question: this.get(scope, questionId),
		}));
	}

	hasPending(scope: string): boolean {
		return !!this.database.prepare(`${pendingQuestionEvents} LIMIT 1`).get(scope);
	}

	ack(scope: string, questionId: string, eventId: string): boolean {
		return this.write(() => {
			const question = this.get(scope, questionId);
			const event = this.database
				.prepare(`SELECT position FROM question_event
				WHERE question_id=? AND id=? AND kind IN ('validate','reopen','cancel')`)
				.get(questionId, eventId);
			if (!event) throw new TaskError("not_found");
			if (event.position !== question.lifecycle) throw new TaskError("conflict");
			this.markRead(questionId, eventId);
			return true;
		});
	}

	private eventAt(position: number): QuestionEvent {
		return this.database
			.prepare(`SELECT ${eventColumns} FROM question_event WHERE position=?`)
			.get(position) as unknown as QuestionEvent;
	}

	private matches(
		questionId: string,
		eventId: string,
		kind: QuestionEvent["kind"],
		body: string | null,
		option: number | null,
		replyTo: string | null,
	): boolean {
		const existing = this.database
			.prepare("SELECT question_id,kind,body,option,reply_to FROM question_event WHERE id=?")
			.get(eventId);
		if (!existing) return false;
		if (
			existing.question_id !== questionId ||
			existing.kind !== kind ||
			existing.body !== body ||
			existing.option !== option ||
			existing.reply_to !== replyTo
		)
			throw new TaskError("conflict");
		return true;
	}

	private insertEvent(
		questionId: string,
		eventId: string,
		kind: QuestionEvent["kind"],
		body: string | null,
		option: number | null,
		replyTo: string | null,
	): void {
		this.database
			.prepare(`INSERT INTO question_event
			(id,question_id,kind,body,option,reply_to,created_at) VALUES (?,?,?,?,?,?,?)`)
			.run(eventId, questionId, kind, body, option, replyTo, this.now());
	}

	private markRead(questionId: string, eventId: string): void {
		this.database
			.prepare(`UPDATE question_event SET read_at=max(created_at,?)
			WHERE question_id=? AND id=? AND read_at IS NULL`)
			.run(this.now(), questionId, eventId);
	}
}
