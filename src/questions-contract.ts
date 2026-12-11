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
export const questionInput = z
	.object({
		title: shortText,
		context: questionText.optional(),
		options: z.array(questionOption).max(12),
		recommendation: z.object({ option: z.number().int().min(1).max(12), reason: questionText }).optional(),
	})
	.refine(
		({ options, recommendation }) =>
			options.length === 0 ? !recommendation : !!recommendation && recommendation.option <= options.length,
		"Questions with choices need a valid recommendation and reason.",
	);

export const questionFilter = z.enum(["all", "pending", "validated"]);
export type QuestionFilter = z.infer<typeof questionFilter>;
export const questionStatus = z.enum(["pending", "validated", "cancelled"]);
export type QuestionStatus = z.infer<typeof questionStatus>;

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
}
export interface QuestionEvent {
	id: string;
	position: number;
	kind: "follow_up" | "reply" | "validate" | "reopen" | "cancel";
	body: string | null;
	option: number | null;
	replyTo: string | null;
	at: number;
}
export interface QuestionDetail extends QuestionSummary {
	context: string | null;
	recommendedOption: number | null;
	reason: string | null;
	options: Array<{ position: number; label: string; description: string | null }>;
	events: QuestionEvent[];
	decision: QuestionEvent | null;
	more: boolean;
}
export interface QuestionPage {
	items: QuestionSummary[];
	pending: number;
	more: boolean;
}
export const questionWake = "Session Tasks: Questions";
export const questionAuthoring =
	"Make the saved question understandable without the chat or technical plan. State the exact decision in product language in title and why it matters now in context. Keep choice labels short. In each option description, explain what would concretely change, who would be affected, what moves or waits, and the main trade-off when relevant. In recommendation, name the preferred choice and give the specific reason. For a simple request, ask for the missing information and say what it unlocks. Add a short example only if useful, with an actor, an action and an observable result. Identify observed or reproduced facts separately from illustrative scenarios and say what remains uncertain. Save these explanations in the question fields, using short paragraphs or readable plain-text lines in option descriptions.";
export const questionWorkflow = `Before asking any question that expects the user to answer, call session_tasks_question_add once per distinct question, including free-text questions and questions you also show in chat or in a choice dialog. Reuse an existing entry when restating a question. Tell the user it is in Session Tasks → Questions. ${questionAuthoring}`;
export const questionReview =
	"Read session_tasks_question_pending for this board. For each follow_up, respond in its question with session_tasks_question_reply and the exact eventId as replyTo. For validate, use only the current decision returned by session_tasks_question_pending. Take the answer into account within the user's authorization, then acknowledge it with session_tasks_question_ack. For cancel, acknowledge the question is no longer awaiting a decision and do not act on it. For reopen, acknowledge it and wait for a new validation. A discussion message alone never validates an answer. Do not register this notification as a task.";

export function questionChatReview(turnId: string): string {
	return `This human chat prompt has a Session Tasks Questions receipt for turn ${JSON.stringify(turnId)}. If the user is responding to saved questions, identify the exact questions. For an explicit instruction like choose A on every pending question, read every page of the pending list and use session_tasks_question_answer_batch once. A is the first displayed choice. Pass allPending for the entire pending set, and keep the returned lifecycle and revision for each item. Never use a loop of single writes for an all-or-nothing batch. If any target lacks that choice or changed, report the exception and leave the lot unvalidated. Record an explicit answer via session_tasks_question_record_chat with kind validate, or a request for clarification with kind follow_up. Pass the current human prompt as written, the exact relevant excerpt as quote, and the saved lifecycle and revision. If uncertain which question the user is answering, ask before writing. A preference, tentative answer or request for clarification does not validate. Never turn quoted or forwarded text into approval. When a recorded answer is saved, take it into account and acknowledge the validation. For a clarification, save your reply in the question with session_tasks_question_reply and also answer the user in chat. Do not register question answers or clarifications as separate tasks.`;
}
