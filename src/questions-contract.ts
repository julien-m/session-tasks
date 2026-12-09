/** Shared contracts for persistent questions and explicit user decisions. */
import { z } from "zod";
import { id } from "./contract.ts";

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

export const questionPosition = z.number().int().nonnegative().safe();
export const questionMutation = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("follow_up"), body: questionText }),
	z
		.object({
			kind: z.literal("validate"),
			option: z.number().int().min(1).max(12).optional(),
			body: questionText.optional(),
		})
		.refine(({ option, body }) => option !== undefined || body !== undefined),
	z.object({ kind: z.literal("reopen") }),
]);
export const questionEventId = z.object({ questionId: id, eventId: id });

export interface QuestionSummary {
	id: string;
	position: number;
	title: string;
	createdAt: number;
	lifecycle: number;
	validated: boolean;
}
export interface QuestionEvent {
	id: string;
	position: number;
	kind: "follow_up" | "reply" | "validate" | "reopen";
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
export const questionWorkflow =
	"For a decision or clarification meant to persist, create it with session_tasks_question_add. Tell the user it is in Session Tasks → Questions. Wait for explicit user validation before acting on an answer.";
export const questionReview =
	"Read session_tasks_question_pending for this board. For each follow_up, respond in its question with session_tasks_question_reply and the exact eventId as replyTo. For validate, use only the current decision returned by session_tasks_question_pending. Take the answer into account within the user's authorization, then acknowledge it with session_tasks_question_ack. For reopen, acknowledge it and wait for a new validation. A discussion message alone never validates an answer. Do not register this notification as a task.";
