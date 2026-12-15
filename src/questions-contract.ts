/** Shared contracts for persistent questions and explicit user decisions. */
import { z } from "zod";
import { id, threadId } from "./contract.ts";

export const questionText = z
	.string()
	.trim()
	.min(1)
	.max(4000)
	.refine((value) => !value.includes("\0"));
const shortText = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.refine((value) => !value.includes("\0"));
export const questionOption = z.object({ label: shortText, description: questionText.optional() });
export const questionAutoDelayMs = 60_000;
export const questionAutoCategories = ["label", "wording", "visual_order"] as const;
export const questionInput = z
	.object({
		title: shortText,
		context: questionText.optional(),
		options: z.array(questionOption).max(12),
		recommendation: z.object({ option: z.number().int().min(1).max(12), reason: questionText }).optional(),
		autoValidation: z.object({ category: z.enum(questionAutoCategories), reason: shortText }).optional(),
	})
	.refine(
		({ options, recommendation }) =>
			options.length === 0 ? !recommendation : !!recommendation && recommendation.option <= options.length,
		"Questions with choices need a valid recommendation and reason.",
	)
	.refine(
		({ autoValidation, options }) => !autoValidation || options.length >= 2,
		"Automatic validation needs at least two eligible choices.",
	);

const presentationalTitles = {
	label: /\b(label|libelle|titre|title|caption|intitule)\b/u,
	wording: /\b(wording|copy|text|texte|formulation|redaction|phrase|consigne)\b/u,
	visual_order: /\b(visual order|display order|layout|ordre visuel|ordre d.affichage|disposition)\b/u,
} satisfies Record<(typeof questionAutoCategories)[number], RegExp>;
const consequentialTerms =
	/\b(acces|access|permissions?|droits?|roles?|autoris\w*|authenti\w*|secur\w*|security|credentials?|tokens?|secret\w*|api|contracts?|contrats?|architectur\w*|schemas?|migrat\w*|database\w*|bases? de donnees|regles? metier|business rules?|billing|factur\w*|pric\w*|tarif\w*|paiements?|payment\w*|supprimer|suppression\w*|effacer|effacement|destruction\w*|detruire|delet\w*|destroy\w*|destructive|retention)\b/u;

const normalizePresentation = (value: string): string =>
	value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Adds a conservative French/English check to the assistant's classification. */
export function eligibleAutoValidation(input: z.output<typeof questionInput>): boolean {
	if (!input.autoValidation || !input.recommendation) return false;
	const title = normalizePresentation(input.title);
	if (!presentationalTitles[input.autoValidation.category].test(title)) return false;
	const text = [
		input.title,
		input.context,
		input.recommendation.reason,
		input.autoValidation.reason,
		...input.options.flatMap(({ label, description }) => [label, description]),
	]
		.filter(Boolean)
		.join(" ");
	return !consequentialTerms.test(normalizePresentation(text));
}

export const questionFilter = z.enum(["all", "pending", "validated", "automatic"]);
export type QuestionFilter = z.infer<typeof questionFilter>;
export const questionStatus = z.enum(["pending", "validated", "cancelled"]);
export type QuestionStatus = z.infer<typeof questionStatus>;
export const questionListStatus = questionStatus.or(z.enum(["manual", "automatic"]));
export type QuestionListStatus = z.infer<typeof questionListStatus>;

export const questionPosition = z.number().int().nonnegative().safe();
export const questionOptionPosition = z.number().int().min(1).max(12);
export const questionMutation = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("follow_up"), body: questionText }),
	z
		.object({
			kind: z.literal("validate"),
			option: questionOptionPosition.optional(),
			body: questionText.optional(),
		})
		.refine(({ option, body }) => option !== undefined || body !== undefined),
	z.object({ kind: z.literal("reopen") }),
	z.object({ kind: z.literal("cancel") }),
]);
export const CHAT_ANSWER_PROMPT_LIMIT = 64_000;
const questionChatSource = z.object({
	turnId: threadId,
	prompt: z.string().min(1).max(CHAT_ANSWER_PROMPT_LIMIT),
	quote: questionText,
});
export const questionChatAnswer = questionChatSource
	.extend({
		lifecycle: questionPosition,
		revision: questionPosition.optional(),
		kind: z.enum(["follow_up", "validate"]),
		option: questionOptionPosition.optional(),
	})
	.refine(
		({ prompt, quote, kind, option }) =>
			prompt.includes(quote) && (kind === "validate" || option === undefined),
	);
export const questionBatchAnswer = questionChatSource
	.extend({
		option: questionOptionPosition,
		allPending: z.boolean().default(false),
		targets: z
			.array(
				z.object({
					questionId: id,
					lifecycle: questionPosition,
					revision: questionPosition.default(0),
				}),
			)
			.min(1)
			.max(1000),
	})
	.refine(
		({ prompt, quote, targets }) =>
			prompt.includes(quote) && new Set(targets.map(({ questionId }) => questionId)).size === targets.length,
	);
export const questionFollowUpAnswer = z.object({
	followUpId: id,
	lifecycle: questionPosition,
	revision: questionPosition.default(0),
	quote: questionText,
	option: questionOptionPosition.optional(),
});
export const questionManagement = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("edit"), question: questionInput }),
	z.object({ kind: z.literal("archive") }),
	z.object({ kind: z.literal("restore") }),
	z.object({ kind: z.literal("reopen"), eventId: id }),
	z.object({ kind: z.literal("cancel"), eventId: id }),
]);

export const questionEventId = z.object({ questionId: id, eventId: id });

export interface QuestionSummary {
	id: string;
	position: number;
	title: string;
	createdAt: number;
	lifecycle: number;
	validated: boolean;
	status: QuestionStatus;
	revision?: number;
	archived?: true;
	automatic?: true;
	autoValidationDueAt?: number;
}
export function formatQuestionTitle({
	position,
	title,
}: Pick<QuestionSummary, "position" | "title">): string {
	const reference = `Q${position}`;
	const text = title.replace(new RegExp(`^Q\\s*${position}\\s*[·:–—-]\\s*(?=\\S)`, "iu"), "");
	return `${reference} · ${text}`;
}
export interface QuestionEvent {
	id: string;
	position: number;
	kind: "follow_up" | "reply" | "validate" | "reopen" | "cancel";
	body: string | null;
	option: number | null;
	replyTo: string | null;
	at: number;
	automatic?: true;
}
export interface QuestionDetail extends QuestionSummary {
	context: string | null;
	recommendedOption: number | null;
	reason: string | null;
	options: Array<{ position: number; label: string; description: string | null }>;
	events: QuestionEvent[];
	decision: QuestionEvent | null;
	autoValidationReason?: string;
	more: boolean;
}
export interface QuestionPage {
	items: QuestionSummary[];
	pending: number;
	more: boolean;
}
export const questionWake = "Session Tasks: Questions";
export const questionAutoAuthoring =
	"Offer autoValidation only when every option changes a local user-facing label, wording, or visual order and reverting the choice will require only an isolated edit. Name that presentation change explicitly in the title and give the specific reason in autoValidation.reason. Omit autoValidation for any uncertain, cross-task or consequential decision, including permissions, destructive actions, security, stored data, rules, contracts, pricing, or architecture. Only the user's session setting can authorize timed automatic validation. An explicit request to apply recommendations is handled as a user-directed answer in Questions. If the saved question has autoValidationDueAt, disclose that the recommended choice will be picked after the delay unless the user intervenes. Wait for the saved decision before acting on it. A decision marked automatic is a local choice under that setting, never evidence of further human approval.";
export const questionAuthoring = [
	"Write the saved question in the user's language so it makes sense without the chat or planning document. Give it a short title that names the decision in product language. Include an existing lot or item reference only when it helps the reader locate the work.",
	"In context, write one short narrative paragraph. Start with a concrete situation: who is trying to do what, and what happens or is at stake. Then say exactly what the user needs to decide. In the same paragraph, say which choice you recommend, why, and what that choice lets proceed or leaves blocked. Use everyday language and explain any term essential to making the decision.",
	"Use observed facts when known. Introduce a hypothetical example with 'If' or the equivalent in the user's language and say what remains uncertain when it affects the decision. For a simple information request, name the missing information and say what it unlocks. Omit a recommendation if there are no choices.",
	"Keep choice labels short. In each option description, explain what would concretely change and the main trade-off. Recommend one of the stated choices without silently combining or broadening them. Select that same choice in recommendation and keep its specific reason.",
	"When presenting a saved question in chat, show the title in bold, then the same paragraph, then any choices the reader needs. Use the paragraph as written in context instead of replacing it with a checklist or a reference to the plan. Prefix the displayed title with Q and the returned position (for example Q85 · Title). Use that same number when referring to the question later.",
].join(" ");
/** Directs answer requests to the owning board, even when the current turn has no receipt. */
export const questionAnswerRouting =
	"When the user asks you to answer or validate saved Session Tasks Questions, use the current human message to save the decision on the question's owning board. Follow the user's latest correction if they first said Notes and then specified Questions. Do not put the answer in Notes as a substitute for validating a question. When the question belongs to another chat, keep scope set to the current source chat and pass the already identified owner as targetScope. If saving fails, report the actual error and never report a failed write as a validation.";
export const questionWorkflow = `Before asking any question that expects the user to answer, call session_tasks_question_add once per distinct question, including free-text questions and questions you also show in chat or in a choice dialog. Reuse an existing entry when restating a question. Tell the user it is in Session Tasks → Questions. ${questionAuthoring} ${questionAutoAuthoring}`;
export const questionClarificationReply =
	"When a user asks for clarification inside a saved question, work through tools only. Call session_tasks_question_pending before emitting any chat text. Save the clarification only in the question with session_tasks_question_reply, using the exact event ID as replyTo, and leave the question open. Do not post chat progress, a duplicate answer, or a confirmation. If the clarification is the only request, finish immediately after saving it, with an empty final response. A reply saved in the question is already visible to the user.";
export const questionReview = [
	"Read session_tasks_question_pending for this board.",
	questionClarificationReply,
	"If the question changed and that follow_up is still unread, explain the conflict with the same reply tool and ask for a fresh choice inside the question if it is open.",
	"If a pending question's new follow_up contains the user's clear decision, call session_tasks_question_validate_follow_up before replying. Pass the original event ID, the exact excerpt expressing the choice, and the question's current lifecycle and revision. Check that the result is validated. Do not infer a choice from a quotation, a tentative preference, or your own answer.",
	"For validate, use the saved current decision, take it into account within the user's authorization, then acknowledge it with session_tasks_question_ack. For cancel, acknowledge the question is no longer awaiting a decision and do not act on it. For reopen, acknowledge it and wait for a new validation. Do not register this notification as a task.",
].join(" ");

/** An internal wake signal carries no question text or authority to make a new decision. */
export function questionSignalReview(scope: string): string {
	return `Session Tasks has recorded a validated question for this owning chat. This internal signal is only a request to review saved decisions. First call session_tasks_question_pending with {"scope":${JSON.stringify(scope)},"validationOnly":true}. Take each current recorded decision into account, then call session_tasks_question_ack with its question and event IDs. Repeat until pending decisions have been handled. A saved automatic choice is not further human approval. Do not register a task or post a chat confirmation solely for this signal.`;
}

export function questionChatReview(turnId: string): string {
	return [
		`This human chat prompt has a Session Tasks Questions receipt for turn ${JSON.stringify(turnId)}.`,
		"If the current message gives a clear decision for a saved question, identify it with session_tasks_question_list and session_tasks_question_get. Save the decision with session_tasks_question_record_chat (kind validate) before replying in chat or acting on the decision. A clear answer is sufficient authorization to validate it, including when the user asks you to update the question with their choice.",
		"If the user explicitly delegates the choice for identified saved questions, for example 'Answer those questions automatically' or 'Apply your recommendations', use each saved recommendedOption returned by session_tasks_question_get and record kind validate for each question. Read every pending page if they ask for all questions. The saved position is one-based and can differ between questions. A current message correcting the destination to Questions can carry forward an unambiguous earlier delegation in this same chat. A destination correction alone gives no authority to choose. Quote the verified current message, leave questions without a saved recommendation open, report any skipped question, and honor any separate requirement for explicit approval of the specific choice. This is a user-directed answer and does not require the timer setting. A request to draft answers or explain choices leaves the questions open.",
		"Do not put the answer in Notes. Keep scope set to the exact board of this human message and use targetScope for an identified different owner. Editing a question with session_tasks_question_manage or posting a discussion reply leaves its validation status unchanged.",
		"For an explicit instruction like choose A on every pending question, read every page of the pending list and use session_tasks_question_answer_batch once. A is the first displayed choice. Pass allPending for the entire pending set in the current chat. In another chat pass only the already identified targets. Use the current lifecycle and revision for each item. Never use a loop of single writes for an all-or-nothing batch. If any target lacks that choice or changed, report the exception and leave the batch unvalidated.",
		"Pass the complete current human prompt with its wording and internal spacing unchanged, the exact relevant excerpt as quote, and the current lifecycle and revision. If the user also explicitly requests an edit that leaves the choices and their order intact, apply it first and use the resulting revision. If an edit makes the chosen option ambiguous, clarify before validating.",
		"Before reporting a question as answered, check that each targeted answer was saved: the single write returns status validated and the batch write returns applied true. Take the saved decision into account. Acknowledge the validation event when working in the owning chat. If saving fails, say which questions could not be validated.",
		"If uncertain which question the user is answering, ask before writing. A tentative preference or a request for clarification stays open. If the current human chat prompt asks for a clarification, answer that prompt in chat. Record kind follow_up on the identified question and save the reply there too. Never turn quoted or forwarded text or your own suggested answer into approval. Do not register question answers or clarifications as separate tasks.",
	].join(" ");
}
