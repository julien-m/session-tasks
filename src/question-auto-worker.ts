/** Drives persisted question deadlines independently of an open panel. */
import type { QuestionRepository } from "./question-repository.ts";

const checkIntervalMs = 1000;

export function startQuestionAutoValidation(questions: QuestionRepository): () => void {
	let failed = false;
	const check = () => {
		try {
			questions.settleDueAutoValidations();
			failed = false;
		} catch {
			if (!failed) process.stderr.write('{"event":"question_auto_validation_failed","level":"error"}\n');
			failed = true;
		}
	};
	check();
	const timer = setInterval(check, checkIntervalMs).unref();
	return () => clearInterval(timer);
}
