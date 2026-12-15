/** Scoped SQLite operations for questions, discussions, and decisions. */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { TaskError } from "./contract.ts";
import {
	CHAT_ANSWER_PROMPT_LIMIT,
	eligibleAutoValidation,
	type QuestionDetail,
	type QuestionEvent,
	type QuestionFilter,
	type QuestionListStatus,
	type QuestionPage,
	type QuestionSummary,
	questionAutoDelayMs,
	type questionBatchAnswer,
	type questionChatAnswer,
	type questionFollowUpAnswer,
	type questionInput,
	type questionManagement,
	type questionMutation,
} from "./questions-contract.ts";

const PAGE_SIZE = 30;
const columns = `id, position, title, created_at AS createdAt, lifecycle, validated, status, revision, archived,
	EXISTS (SELECT 1 FROM question_auto_validation a
		JOIN question_event e ON e.id=a.event_id
		WHERE a.question_id=q.id AND e.position=q.lifecycle) AS automatic,
	(SELECT due_at FROM scheduled_question_validation WHERE question_id=q.id) AS dueAt`;
const eventColumns = `id, position, kind, body, option, reply_to AS replyTo, created_at AS at,
	EXISTS (SELECT 1 FROM question_auto_validation WHERE event_id=e.id) AS automatic`;
// A human turn that began before the deadline can still record its choice. Bound the hold
// so the deadline can recover if the host exits without a Stop hook.
const dueConditions = `a.event_id IS NULL AND a.due_at<=? AND NOT EXISTS (
	SELECT 1 FROM question_auto_validation_hold h
	JOIN question_chat_prompt p ON p.scope=h.scope AND p.turn_id=h.turn_id
	WHERE h.scope=q.scope AND h.started_at>=q.created_at AND h.started_at<a.due_at AND h.started_at>?
)`;
export const pendingQuestionEvents = `SELECT e.position, e.id, q.id AS questionId, e.kind
FROM managed_question q JOIN question_event e ON e.question_id=q.id
WHERE q.scope=? AND q.archived=0 AND e.read_at IS NULL AND e.kind IN ('follow_up','validate','reopen','cancel')
AND (e.kind='follow_up' OR e.position=q.lifecycle)`;
type SummaryRow = Omit<QuestionSummary, "validated" | "revision" | "archived" | "automatic"> & {
	validated: 0 | 1;
	revision: number;
	archived: 0 | 1;
	automatic: 0 | 1;
	dueAt: number | null;
};
type EventRow = Omit<QuestionEvent, "automatic"> & { automatic: 0 | 1 };
type Management = z.output<typeof questionManagement>;
type Batch = z.output<typeof questionBatchAnswer>;
type ChatReceipt = { digest: string; legacy: boolean };

function summary({ validated, revision, archived, automatic, dueAt, ...row }: SummaryRow): QuestionSummary {
	return {
		...row,
		validated: !!validated,
		...(revision ? { revision } : {}),
		...(archived ? { archived: true } : {}),
		...(automatic ? { automatic: true } : {}),
		...(dueAt !== null ? { autoValidationDueAt: dueAt } : {}),
	};
}
function questionEvent({ automatic, ...row }: EventRow): QuestionEvent {
	return { ...row, ...(automatic ? { automatic: true } : {}) };
}
type Input = z.output<typeof questionInput>;
type Mutation = z.output<typeof questionMutation>;

export interface PanelFollowUp {
	scope: string;
	questionId: string;
	eventId: string;
	lifecycle: number;
	revision?: number | undefined;
	body: string;
}

export type PanelFollowUpResult = QuestionDetail & { followUpReview?: true };

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function sourceEventId(parts: readonly string[]): string {
	const hash = digest(JSON.stringify(parts));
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
		const row = this.database
			.prepare(`SELECT CASE WHEN s.auto_filter=1 THEN 'automatic' ELSE f.filter END AS filter
			FROM board b LEFT JOIN question_panel_view f ON f.scope=b.scope
			LEFT JOIN question_auto_settings s ON s.scope=b.scope WHERE b.scope=?`)
			.get(scope) as { filter: QuestionFilter | null } | undefined;
		return row?.filter ?? "all";
	}

	savePanelFilter(scope: string, filter: QuestionFilter): void {
		this.assertScope(scope);
		this.write(() => {
			this.database
				.prepare(`INSERT INTO question_auto_settings(scope,auto_filter) VALUES (?,?)
					ON CONFLICT(scope) DO UPDATE SET auto_filter=excluded.auto_filter`)
				.run(scope, Number(filter === "automatic"));
			if (filter !== "automatic") {
				this.database
					.prepare(`INSERT INTO question_panel_view(scope,filter) VALUES (?,?)
					ON CONFLICT(scope) DO UPDATE SET filter=excluded.filter`)
					.run(scope, filter);
			}
		});
	}

	autoValidationEnabled(scope: string): boolean {
		this.assertScope(scope);
		return (
			this.database.prepare("SELECT enabled FROM question_auto_settings WHERE scope=?").get(scope)
				?.enabled === 1
		);
	}

	setAutoValidation(scope: string, enabled: boolean): void {
		this.assertScope(scope);
		this.write(() => {
			const wasEnabled = this.autoValidationEnabled(scope);
			this.database
				.prepare(`INSERT INTO question_auto_settings(scope,enabled) VALUES (?,?)
				ON CONFLICT(scope) DO UPDATE SET enabled=excluded.enabled`)
				.run(scope, Number(enabled));
			if (enabled && !wasEnabled) this.scheduleExistingQuestions(scope, this.now() + questionAutoDelayMs);
			if (!enabled) {
				this.database
					.prepare(`INSERT OR IGNORE INTO question_auto_candidate
					SELECT a.question_id,a.category,a.reason FROM question_auto_validation a
					JOIN question q ON q.id=a.question_id WHERE q.scope=? AND a.event_id IS NULL`)
					.run(scope);
				this.database
					.prepare(`DELETE FROM question_auto_validation WHERE event_id IS NULL
					AND question_id IN (SELECT id FROM question WHERE scope=?)`)
					.run(scope);
			}
		});
	}

	private saveAutoCandidate(id: string, eligibility?: Input["autoValidation"]): void {
		this.database
			.prepare(`INSERT INTO question_auto_candidate VALUES (?,?,?)
			ON CONFLICT(question_id) DO UPDATE SET category=excluded.category,reason=excluded.reason`)
			.run(id, eligibility?.category ?? null, eligibility?.reason ?? null);
	}

	private scheduleExistingQuestions(scope: string, deadline: number): void {
		this.database
			.prepare(`INSERT OR IGNORE INTO question_auto_validation(question_id,due_at,category,reason)
			SELECT q.id,?,c.category,c.reason FROM managed_question q
			JOIN question_auto_candidate c ON c.question_id=q.id
			WHERE q.scope=? AND q.status='pending' AND q.archived=0 AND q.revision=0 AND q.lifecycle=0
			AND q.recommended_option IS NOT NULL AND c.category IS NOT NULL AND NOT EXISTS (
				SELECT 1 FROM question_event e WHERE e.question_id=q.id AND e.kind='follow_up'
			)`)
			.run(deadline, scope);
	}

	deferAutoValidation(scope: string, questionId: string, lifecycle: number, revision = 0): QuestionDetail {
		return this.write(() => {
			const current = this.get(scope, questionId);
			if (current.lifecycle !== lifecycle || (current.revision ?? 0) !== revision)
				throw new TaskError("conflict");
			if (current.archived || current.status !== "pending") throw new TaskError("invalid_state");
			this.saveAutoCandidate(questionId);
			this.database
				.prepare("DELETE FROM question_auto_validation WHERE question_id=? AND event_id IS NULL")
				.run(questionId);
			return this.get(scope, questionId);
		});
	}

	/** Settles due recommendations in one transaction, including rechecking eligibility against other writers. */
	settleDueAutoValidations(): void {
		const now = this.now();
		const expiredHold = now - 2 * questionAutoDelayMs;
		if (
			!this.database
				.prepare(`SELECT 1 FROM question_auto_validation a JOIN question q ON q.id=a.question_id
				WHERE ${dueConditions} LIMIT 1`)
				.get(now, expiredHold)
		)
			return;
		this.write(() => {
			const due = this.database
				.prepare(`SELECT a.question_id AS id, s.recommended_option AS option
				FROM question_auto_validation a JOIN question q ON q.id=a.question_id
				LEFT JOIN scheduled_question_validation s ON s.question_id=a.question_id
				WHERE ${dueConditions} ORDER BY a.due_at,a.question_id LIMIT ?`)
				.all(now, expiredHold, PAGE_SIZE) as Array<{ id: string; option: number | null }>;
			for (const { id, option } of due) {
				if (option === null) {
					this.database.prepare("DELETE FROM question_auto_validation WHERE question_id=?").run(id);
				} else {
					const eventId = sourceEventId(["auto-validation", id]);
					this.insertEvent(id, 0, eventId, "validate", null, option, null);
					this.queueSignal(eventId);
					this.database
						.prepare("UPDATE question_auto_validation SET event_id=? WHERE question_id=?")
						.run(eventId, id);
				}
			}
		});
	}

	list(scope: string, status: QuestionListStatus | boolean, before: number, archived = false): QuestionPage {
		this.assertScope(scope);
		const selected = typeof status === "boolean" ? (status ? "validated" : "pending") : status;
		const currentStatus = selected === "manual" || selected === "automatic" ? "validated" : selected;
		const automatic = selected === "automatic" ? 1 : selected === "manual" ? 0 : null;
		const rows = this.database
			.prepare(`SELECT * FROM (
				SELECT ${columns} FROM managed_question q
				WHERE scope=? AND archived=? AND (?=1 OR status=?) AND position<?
			) WHERE (? IS NULL OR automatic=?) ORDER BY position DESC LIMIT ?`)
			.all(
				scope,
				Number(archived),
				Number(archived),
				currentStatus,
				before,
				automatic,
				automatic,
				PAGE_SIZE + 1,
			) as unknown as SummaryRow[];
		const pending = Number(
			this.database
				.prepare(
					"SELECT count(*) AS total FROM managed_question WHERE scope=? AND archived=0 AND status='pending'",
				)
				.get(scope)?.total,
		);
		return {
			items: rows.slice(0, PAGE_SIZE).map(summary),
			pending,
			more: rows.length > PAGE_SIZE,
		};
	}

	get(scope: string, questionId: string, before = Number.MAX_SAFE_INTEGER): QuestionDetail {
		const row = this.database
			.prepare(`SELECT ${columns}, context, recommended_option AS recommendedOption, reason,
				(SELECT reason FROM question_auto_validation WHERE question_id=q.id) AS autoReason
			FROM managed_question q WHERE id=? AND scope=?`)
			.get(questionId, scope) as
			| (SummaryRow &
					Pick<QuestionDetail, "context" | "recommendedOption" | "reason"> & { autoReason: string | null })
			| undefined;
		if (!row) throw new TaskError("not_found");
		const options = this.database
			.prepare("SELECT position,label,description FROM question_option WHERE question_id=? ORDER BY position")
			.all(questionId) as unknown as QuestionDetail["options"];
		const events = this.database
			.prepare(`SELECT ${eventColumns} FROM question_event e
			WHERE question_id=? AND position<? ORDER BY position DESC LIMIT ?`)
			.all(questionId, before, PAGE_SIZE + 1) as unknown as EventRow[];
		const { context, recommendedOption, reason, autoReason, ...state } = row;
		return {
			...summary(state),
			context,
			recommendedOption,
			reason,
			...(autoReason && (state.automatic || state.dueAt !== null)
				? { autoValidationReason: autoReason }
				: {}),
			options,
			events: events.slice(0, PAGE_SIZE).reverse().map(questionEvent),
			decision: row.validated ? this.eventAt(row.lifecycle) : null,
			more: events.length > PAGE_SIZE,
		};
	}

	add(scope: string, questionId: string, input: Input): QuestionDetail {
		this.assertScope(scope);
		return this.write(() => {
			const createdAt = this.now();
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
					createdAt,
				).changes;
			if (created) {
				const insert = this.database.prepare(
					"INSERT INTO question_option(question_id,position,label,description) VALUES (?,?,?,?)",
				);
				for (const [index, option] of input.options.entries()) {
					insert.run(questionId, index + 1, option.label, option.description ?? null);
				}
				const eligibility = eligibleAutoValidation(input) ? input.autoValidation : undefined;
				this.saveAutoCandidate(questionId, eligibility);
				if (eligibility && this.autoValidationEnabled(scope)) {
					this.database
						.prepare(`INSERT INTO question_auto_validation(question_id,due_at,category,reason)
							VALUES (?,?,?,?)`)
						.run(questionId, createdAt + questionAutoDelayMs, eligibility.category, eligibility.reason);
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

	changes(scope: string, questionId: string, before: number) {
		this.get(scope, questionId);
		const rows = this.database
			.prepare(`SELECT revision,kind,created_at AS at,previous
			FROM question_change WHERE question_id=? AND revision<? ORDER BY revision DESC LIMIT ?`)
			.all(questionId, before, PAGE_SIZE + 1) as Array<{
			revision: number;
			kind: Management["kind"];
			at: number;
			previous: string | null;
		}>;
		return {
			items: rows.slice(0, PAGE_SIZE).map(({ previous, ...row }) => ({
				...row,
				...(previous ? { previous: JSON.parse(previous) as Input } : {}),
			})),
			more: rows.length > PAGE_SIZE,
		};
	}

	manage(
		scope: string,
		questionId: string,
		revision: number,
		lifecycle: number,
		input: Management,
	): QuestionDetail {
		return this.write(() => {
			const question = this.get(scope, questionId);
			if (input.kind === "reopen" || input.kind === "cancel") {
				return this.recordUserEvent(
					scope,
					questionId,
					input.eventId,
					lifecycle,
					{ kind: input.kind },
					revision,
				);
			}
			if ((question.revision ?? 0) !== revision || question.lifecycle !== lifecycle)
				throw new TaskError("conflict");
			if (input.kind === "archive" && question.archived) return question;
			if (input.kind === "restore" && !question.archived) return question;
			let previous: string | null = null;
			if (input.kind === "edit") {
				if (question.archived || question.status !== "pending") throw new TaskError("invalid_state");
				const prior: Input = {
					title: question.title,
					context: question.context ?? undefined,
					options: question.options.map(({ label, description }) => ({
						label,
						description: description ?? undefined,
					})),
					recommendation:
						question.recommendedOption && question.reason
							? { option: question.recommendedOption, reason: question.reason }
							: undefined,
				};
				previous = JSON.stringify(prior);
				if (previous === JSON.stringify(input.question)) return question;
				// An option recorded in a prior decision retains its label and position after reopening.
				const used = this.database
					.prepare("SELECT DISTINCT option FROM question_event WHERE question_id=? AND option IS NOT NULL")
					.all(questionId) as { option: number }[];
				const edited = input.question;
				if (used.some(({ option }) => prior.options[option - 1]?.label !== edited.options[option - 1]?.label))
					throw new TaskError("conflict");
				this.database
					.prepare(`UPDATE question SET title=?, context=?, recommended_option=?, reason=? WHERE id=?`)
					.run(
						edited.title,
						edited.context ?? null,
						edited.recommendation?.option ?? null,
						edited.recommendation?.reason ?? null,
						questionId,
					);
				const upsert = this.database.prepare(`INSERT INTO question_option VALUES (?,?,?,?)
					ON CONFLICT(question_id,position) DO UPDATE SET label=excluded.label,description=excluded.description`);
				for (const [index, option] of edited.options.entries())
					upsert.run(questionId, index + 1, option.label, option.description ?? null);
				this.database
					.prepare("DELETE FROM question_option WHERE question_id=? AND position>?")
					.run(questionId, edited.options.length);
			}
			this.database
				.prepare("INSERT INTO question_change VALUES (?,?,?,?,?,?)")
				.run(questionId, revision + 1, input.kind, Number(input.kind === "archive"), previous, this.now());
			return this.get(scope, questionId);
		});
	}

	/** Retains each receipt within the active human turn. No chat text is persisted here. */
	observeChatPrompt(scope: string, turnId?: string, prompt?: string): boolean {
		const startedAt = this.now();
		return this.write(() => {
			// Chat clients may omit surrounding whitespace when copying the current prompt into a tool call.
			const normalizedPrompt = prompt?.trim();
			if (turnId) {
				// Codex can deliver multiple human messages with the same turn ID.
				this.database
					.prepare("DELETE FROM question_chat_prompt WHERE scope=? AND turn_id<>?")
					.run(scope, turnId);
				if (!normalizedPrompt || !prompt || prompt.length > CHAT_ANSWER_PROMPT_LIMIT) {
					// An unverifiable message must not revoke other human messages already seen in this turn.
					this.database
						.prepare("DELETE FROM question_auto_validation_hold WHERE scope=? AND turn_id<>?")
						.run(scope, turnId);
					return false;
				}
				this.database
					.prepare(`INSERT INTO question_chat_prompt (scope,turn_id,digest) VALUES (?,?,?)
						ON CONFLICT(scope,turn_id,digest) DO NOTHING`)
					.run(scope, turnId, digest(normalizedPrompt));
				this.database
					.prepare(`INSERT INTO question_auto_validation_hold(scope,turn_id,started_at)
					SELECT ?,?,? WHERE EXISTS (
						SELECT 1 FROM scheduled_question_validation WHERE scope=? AND due_at>?
					)
					ON CONFLICT(scope) DO UPDATE SET turn_id=excluded.turn_id,started_at=excluded.started_at
					WHERE turn_id<>excluded.turn_id`)
					.run(scope, turnId, startedAt, scope, startedAt);
				return true;
			}
			this.database.prepare("DELETE FROM question_chat_prompt WHERE scope=?").run(scope);
			this.finishAutoValidationHold(scope);
			return false;
		});
	}

	finishAutoValidationHold(scope: string, turnId?: string): void {
		this.database
			.prepare("DELETE FROM question_auto_validation_hold WHERE scope=? AND (? IS NULL OR turn_id=?)")
			.run(scope, turnId ?? null, turnId ?? null);
	}

	/** Saves a verbatim reply only when the hook observed the matching user prompt. */
	recordChatAnswer(
		scope: string,
		questionId: string,
		input: z.output<typeof questionChatAnswer>,
		sourceScope = scope,
	): QuestionDetail {
		return this.write(() => {
			const receipt = this.verifyChatSource(sourceScope, input);
			const eventId = this.chatEventId(sourceScope, questionId, receipt, input);
			const mutation =
				input.kind === "validate"
					? ({ kind: input.kind, option: input.option, body: input.quote } as const)
					: ({ kind: input.kind, body: input.quote } as const);
			const saved = this.recordUserEvent(
				scope,
				questionId,
				eventId,
				input.lifecycle,
				mutation,
				input.revision,
			);
			if (scope !== sourceScope && input.kind === "validate") {
				if (saved.archived || saved.decision?.id !== eventId) throw new TaskError("conflict");
				this.queueSignal(eventId);
			}
			return saved;
		});
	}

	private verifyChatSource(scope: string, input: Pick<Batch, "turnId" | "prompt" | "quote">): ChatReceipt {
		const prompt = input.prompt.trim();
		const promptDigest = digest(prompt);
		// An update can leave one in-flight receipt with the pre-normalization digest.
		const receipt = this.database
			.prepare(`SELECT legacy FROM question_chat_prompt WHERE scope=? AND turn_id=? AND digest IN (?,?)
				ORDER BY legacy DESC LIMIT 1`)
			.get(scope, input.turnId, promptDigest, prompt === input.prompt ? promptDigest : digest(input.prompt));
		if (!receipt || !prompt.includes(input.quote)) throw new TaskError("invalid_context");
		return { digest: promptDigest, legacy: receipt.legacy === 1 };
	}

	private chatEventId(
		sourceScope: string,
		questionId: string,
		receipt: ChatReceipt,
		{
			turnId,
			quote,
			kind,
			option,
		}: { turnId: string; quote: string; kind: "validate" | "follow_up"; option?: number | undefined },
	): string {
		const eventId = sourceEventId([sourceScope, turnId, questionId, receipt.digest]);
		if (!receipt.legacy) return eventId;
		const legacyId = sourceEventId([sourceScope, turnId, questionId]);
		// Before schema v4, a saved event had no message fingerprint in its ID. Reuse an exact legacy retry.
		const legacy = this.database
			.prepare(
				"SELECT 1 FROM question_event WHERE id=? AND question_id=? AND kind=? AND body=? AND option IS ?",
			)
			.get(legacyId, questionId, kind, quote, option ?? null);
		return legacy ? legacyId : eventId;
	}

	/** Validates the exact current batch or reports the exceptions before making any change. */
	recordChatBatch(scope: string, input: Batch, sourceScope = scope) {
		return this.write(() => {
			const receipt = this.verifyChatSource(sourceScope, input);
			this.assertScope(scope);
			const targets = new Set(input.targets.map(({ questionId }) => questionId));
			if (targets.size !== input.targets.length) throw new TaskError("invalid_context");
			const legacyBatchDigest = digest(
				JSON.stringify([
					...(sourceScope === scope ? [] : [sourceScope]),
					input.quote,
					input.option,
					input.allPending,
					input.targets
						.toSorted((left, right) => left.questionId.localeCompare(right.questionId))
						.map(({ questionId, lifecycle, revision }) => [questionId, lifecycle, revision]),
				]),
			);
			const batchDigest = digest(JSON.stringify([receipt.digest, legacyBatchDigest]));
			const replayBatch = Boolean(
				this.database
					.prepare("SELECT 1 FROM question_chat_batch WHERE scope=? AND turn_id=? AND digest IN (?,?)")
					.get(scope, input.turnId, batchDigest, receipt.legacy ? legacyBatchDigest : batchDigest),
			);
			const conflicts: Array<{ questionId: string; title?: string; reason: string }> = [];
			const prepared = input.targets.flatMap((target) => {
				let question: QuestionDetail;
				try {
					question = this.get(scope, target.questionId);
				} catch (error) {
					if (!(error instanceof TaskError) || error.code !== "not_found") throw error;
					conflicts.push({ questionId: target.questionId, reason: "not_found" });
					return [];
				}
				const eventId = this.chatEventId(sourceScope, question.id, receipt, {
					...input,
					kind: "validate",
				});
				const event = this.database
					.prepare("SELECT kind,body,option,question_id FROM question_event WHERE id=?")
					.get(eventId);
				const replay =
					replayBatch &&
					event?.kind === "validate" &&
					event.body === input.quote &&
					event.option === input.option &&
					event.question_id === question.id &&
					question.decision?.id === eventId &&
					!question.archived;
				const reason = replay
					? undefined
					: replayBatch ||
							event ||
							question.lifecycle !== target.lifecycle ||
							(question.revision ?? 0) !== target.revision
						? "conflict"
						: question.archived || question.status !== "pending"
							? "invalid_state"
							: !question.options.some(({ position }) => position === input.option)
								? "missing_choice"
								: undefined;
				if (reason) conflicts.push({ questionId: question.id, title: question.title, reason });
				return [{ question, eventId, replay }];
			});
			if (input.allPending && scope !== sourceScope) throw new TaskError("invalid_context");
			if (input.allPending && !replayBatch) {
				const pending = this.database
					.prepare("SELECT id,title FROM managed_question WHERE scope=? AND archived=0 AND status='pending'")
					.iterate(scope) as Iterable<{ id: string; title: string }>;
				for (const { id, title } of pending) {
					if (!targets.has(id)) conflicts.push({ questionId: id, title, reason: "new_pending_question" });
				}
			}
			if (conflicts.length) return { applied: false as const, conflicts };
			const questions = prepared.map(({ question, eventId, replay }) => {
				const saved = replay
					? question
					: this.recordUserEvent(
							scope,
							question.id,
							eventId,
							question.lifecycle,
							{ kind: "validate", option: input.option, body: input.quote },
							question.revision,
						);
				if (!replay && scope !== sourceScope) this.queueSignal(eventId);
				return {
					questionId: saved.id,
					title: saved.title,
					eventId,
					optionLabel: saved.options.find(({ position }) => position === input.option)?.label,
				};
			});
			if (!replayBatch)
				this.database
					.prepare("INSERT INTO question_chat_batch VALUES (?,?,?)")
					.run(scope, input.turnId, batchDigest);
			return { applied: true as const, questions };
		});
	}

	/** Records the user's explicit decision from a new follow-up on the same question. */
	validateFollowUp(
		scope: string,
		questionId: string,
		input: z.output<typeof questionFollowUpAnswer>,
	): QuestionDetail {
		return this.write(() => {
			const question = this.get(scope, questionId);
			const { followUpId, lifecycle, revision, quote, option } = input;
			const source = this.database
				.prepare(`SELECT position,body,read_at,question_revision FROM question_event
				WHERE question_id=? AND id=? AND kind='follow_up'`)
				.get(questionId, followUpId);
			if (typeof source?.body !== "string" || !source.body.includes(quote))
				throw new TaskError("invalid_context");
			const eventId = sourceEventId(["follow_up", scope, questionId, followUpId]);
			if (this.matches(questionId, eventId, "validate", quote, option ?? null, null)) {
				if (question.archived || question.decision?.id !== eventId) throw new TaskError("conflict");
				return question;
			}
			if (
				source.read_at !== null ||
				Number(source.position) <= lifecycle ||
				source.question_revision !== revision
			)
				throw new TaskError("conflict");
			const validated = this.recordUserEvent(
				scope,
				questionId,
				eventId,
				lifecycle,
				{ kind: "validate", option, body: quote },
				revision,
			);
			this.markRead(questionId, followUpId);
			return validated;
		});
	}

	userEvent(
		scope: string,
		questionId: string,
		eventId: string,
		lifecycle: number,
		input: Mutation,
		revision?: number,
	): QuestionDetail {
		return this.write(() => this.recordUserEvent(scope, questionId, eventId, lifecycle, input, revision));
	}

	readPanelFollowUp({ scope, questionId, eventId, body }: PanelFollowUp): PanelFollowUpResult | undefined {
		const question = this.get(scope, questionId);
		if (!this.matches(questionId, eventId, "follow_up", body, null, null)) return undefined;
		const unread = this.database
			.prepare("SELECT 1 FROM question_event WHERE id=? AND read_at IS NULL")
			.get(eventId);
		return unread ? { ...question, followUpReview: true } : question;
	}

	savePanelFollowUp(request: PanelFollowUp, reply?: string): PanelFollowUpResult {
		return this.write(() => {
			const existing = this.readPanelFollowUp(request);
			if (existing) return existing;
			const { scope, questionId, eventId, lifecycle, body, revision } = request;
			const question = this.recordUserEvent(
				scope,
				questionId,
				eventId,
				lifecycle,
				{ kind: "follow_up", body },
				revision,
			);
			if (reply === undefined) return { ...question, followUpReview: true };
			const replyId = sourceEventId(["panel_clarification", questionId, eventId]);
			this.insertEvent(questionId, question.revision ?? 0, replyId, "reply", reply, null, eventId);
			this.markRead(questionId, eventId);
			return this.get(scope, questionId);
		});
	}

	private recordUserEvent(
		scope: string,
		questionId: string,
		eventId: string,
		lifecycle: number,
		input: Mutation,
		revision = 0,
	): QuestionDetail {
		const question = this.get(scope, questionId);
		const body = "body" in input ? (input.body ?? null) : null;
		const option = "option" in input ? (input.option ?? null) : null;
		if (this.matches(questionId, eventId, input.kind, body, option, null)) return question;
		if (question.lifecycle !== lifecycle || (question.revision ?? 0) !== revision)
			throw new TaskError("conflict");
		if (question.archived) throw new TaskError("invalid_state");
		if ((question.status !== "pending") !== (input.kind === "reopen")) throw new TaskError("invalid_state");
		if (option !== null && !question.options.some((item) => item.position === option))
			throw new TaskError("invalid_context");
		this.insertEvent(questionId, revision, eventId, input.kind, body, option, null);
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
			const question = this.get(scope, questionId);
			if (question.archived) throw new TaskError("invalid_state");
			if (this.matches(questionId, eventId, "reply", body, null, replyTo)) return this.get(scope, questionId);
			const target = this.database
				.prepare("SELECT read_at FROM question_event WHERE question_id=? AND id=? AND kind='follow_up'")
				.get(questionId, replyTo);
			if (!target) throw new TaskError("not_found");
			if (target.read_at !== null) throw new TaskError("conflict");
			this.insertEvent(questionId, question.revision ?? 0, eventId, "reply", body, null, replyTo);
			this.markRead(questionId, replyTo);
			return this.get(scope, questionId);
		});
	}

	pending(scope: string, validationOnly = false): Array<{ event: QuestionEvent; question: QuestionDetail }> {
		return this.pendingPage(scope, validationOnly).pending;
	}

	pendingPage(scope: string, validationOnly = false, after = 0) {
		this.assertScope(scope);
		const pageSize = 5;
		const rows = this.database
			.prepare(
				`${pendingQuestionEvents} AND (?=0 OR e.kind='validate') AND e.position>? ORDER BY e.position LIMIT ?`,
			)
			.all(scope, Number(validationOnly), after, pageSize + 1) as Array<{
			position: number;
			questionId: string;
		}>;
		const pending = rows.slice(0, pageSize).map(({ position, questionId }) => ({
			event: this.eventAt(position),
			question: this.get(scope, questionId),
		}));
		const nextAfter = rows.length > pageSize ? (pending.at(-1)?.event.position ?? null) : null;
		return { pending, nextAfter };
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

	private queueSignal(eventId: string): void {
		this.database.prepare("INSERT OR IGNORE INTO question_signal(event_id) VALUES (?)").run(eventId);
	}

	private eventAt(position: number): QuestionEvent {
		return questionEvent(
			this.database
				.prepare(`SELECT ${eventColumns} FROM question_event e WHERE position=?`)
				.get(position) as unknown as EventRow,
		);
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
		revision: number,
		eventId: string,
		kind: QuestionEvent["kind"],
		body: string | null,
		option: number | null,
		replyTo: string | null,
	): void {
		this.database
			.prepare(`INSERT INTO question_event
			(id,question_id,question_revision,kind,body,option,reply_to,created_at) VALUES (?,?,?,?,?,?,?,?)`)
			.run(eventId, questionId, revision, kind, body, option, replyTo, this.now());
	}

	private markRead(questionId: string, eventId: string): void {
		this.database
			.prepare(`UPDATE question_event SET read_at=max(created_at,?)
			WHERE question_id=? AND id=? AND read_at IS NULL`)
			.run(this.now(), questionId, eventId);
	}
}
