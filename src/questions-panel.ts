/** Renders the list, discussion and explicit answer form in the existing Session Tasks panel. */
import type { z } from "zod";
import type { PanelFollowUpResult } from "./question-repository.ts";
import {
	formatQuestionTitle,
	type QuestionDetail,
	type QuestionEvent,
	type QuestionFilter,
	type QuestionPage,
	type QuestionSummary,
	type questionMutation,
} from "./questions-contract.ts";
import { questionsCatalog } from "./questions-messages.ts";

interface QuestionsHost {
	call: <T>(name: string, args?: Record<string, unknown>, timeout?: number) => Promise<T>;
	wake: (title: string) => Promise<void>;
	count: (pending: number) => void;
	markdown: (text: string) => HTMLElement;
	locale: "en" | "fr";
}

function node<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text?: string,
	className?: string,
): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	if (text) el.textContent = text;
	if (className) el.className = className;
	return el;
}
function button(text: string, click?: () => void, className = "quiet"): HTMLButtonElement {
	const el = node("button", text, className);
	el.type = click ? "button" : "submit";
	if (click) el.onclick = click;
	return el;
}
function time(at: number, dates: Intl.DateTimeFormat): HTMLTimeElement {
	const date = new Date(at);
	const el = node("time", dates.format(date), "meta");
	el.dateTime = date.toISOString();
	return el;
}
function inputLabel(text: string, field: HTMLTextAreaElement): HTMLLabelElement {
	const label = node("label", undefined, "field");
	label.append(node("span", text), field);
	return label;
}

export function createQuestionsPanel(host: QuestionsHost) {
	const t = questionsCatalog(host.locale);
	const dates = new Intl.DateTimeFormat(host.locale, { dateStyle: "short", timeStyle: "short" });
	const deadlineTimes = new Intl.DateTimeFormat(host.locale, { timeStyle: "medium" });
	const numbers = new Intl.NumberFormat(host.locale);
	const view = node("div", undefined, "board-list questions-view");
	const feedback = node("div", undefined, "questions-feedback");
	feedback.setAttribute("role", "status");
	const content = node("div", undefined, "questions-stack");
	const filterBar = node("div", undefined, "group board-filters");
	const filterControls = node("div", undefined, "filter-buttons");
	filterControls.setAttribute("role", "group");
	filterControls.setAttribute("aria-label", t.filterGroup);
	filterBar.append(filterControls);
	filterBar.hidden = true;
	const filterButtons = (["all", "pending", "validated", "automatic"] as const).map((value) => {
		const toggle = button(t.filters[value], () => void selectFilter(value));
		filterControls.append(toggle);
		return { value, toggle };
	});
	const autoSettings = node("div", undefined, "questions-stack");
	const autoLabel = node("label", undefined, "question-chain");
	const autoCheck = node("input");
	autoCheck.type = "checkbox";
	autoCheck.name = "question-auto-validation";
	autoCheck.setAttribute("aria-describedby", "question-auto-help");
	const autoHelp = node("p", t.autoHelp, "meta");
	autoHelp.id = "question-auto-help";
	autoLabel.append(autoCheck, node("span", t.autoToggle));
	autoSettings.append(autoLabel, autoHelp);
	autoSettings.hidden = true;
	view.append(autoSettings, feedback, content);
	let generation = 0;
	let filter: QuestionFilter = "all";
	let filterLoaded = false;
	let filterSaving = false;
	let filterScope = 0;
	let filterWrite: Promise<unknown> = Promise.resolve();
	let requesting = false;
	let saving = false;
	let selected: string | undefined;
	let detail: QuestionDetail | undefined;
	const listStates = ["pending", "validated", "automatic", "cancelled"] as const;
	const listQueries = ["pending", "manual", "automatic", "cancelled"] as const;
	let pages: QuestionPage[] | undefined;
	let autoSaving = false;
	let supportsAutoValidation = false;
	let signature = "";
	let followUp = "";
	let answer = "";
	let chain = false;
	let pendingCount = 0;
	let pendingLabel: HTMLElement | undefined;
	let openDiscussion = false;
	let failedWakeTitle: string | undefined;
	let wakeSequence = 0;
	let unconfirmedWrite: { key: string; eventId: string } | undefined;

	autoCheck.onchange = () => {
		const scope = filterScope;
		const requested = autoCheck.checked;
		autoSaving = true;
		autoCheck.disabled = true;
		void host
			.call<{ enabled: boolean }>("set_question_auto_validation", { enabled: requested })
			.then(({ enabled }) => {
				if (filterScope === scope) autoCheck.checked = enabled;
			})
			.catch(() => {
				if (filterScope !== scope) return;
				autoCheck.checked = !requested;
				showFeedback(t.autoSaveError);
			})
			.finally(() => {
				if (filterScope !== scope) return;
				autoSaving = false;
				autoCheck.disabled = false;
				void refresh(true);
			});
	};

	function syncFilterButtons(): void {
		filterBar.hidden = !!selected || !filterLoaded;
		for (const { value, toggle } of filterButtons) {
			toggle.hidden = value === "automatic" && !supportsAutoValidation;
			toggle.setAttribute("aria-pressed", String(value === filter));
			toggle.setAttribute("aria-disabled", String(filterSaving));
		}
	}

	async function selectFilter(value: QuestionFilter): Promise<void> {
		if (filterSaving || filter === value) return;
		const scope = filterScope;
		const previous = filter;
		filter = value;
		filterSaving = true;
		syncFilterButtons();
		renderList();
		const write = host.call("save_question_filter", { filter: value });
		filterWrite = Promise.allSettled([filterWrite, write]).then(() => undefined);
		try {
			await write;
		} catch {
			if (filterScope !== scope) return;
			filter = previous;
			if (!selected) renderList();
			showFeedback(t.filterSaveError);
		} finally {
			if (filterScope === scope) {
				filterSaving = false;
				syncFilterButtons();
			}
		}
	}

	function updatePending(count: number): void {
		pendingCount = count;
		if (pendingLabel) pendingLabel.textContent = t.remaining(count, numbers.format(count));
		host.count(count);
	}

	function showFeedback(text = ""): void {
		feedback.replaceChildren();
		if (text) feedback.append(node("p", text, "notice"));
		const retryTitle = failedWakeTitle;
		if (retryTitle) feedback.append(button(t.notify, () => void notify(retryTitle)));
	}
	async function notify(title: string, success = ""): Promise<void> {
		const attempt = ++wakeSequence;
		try {
			await host.wake(title);
			if (wakeSequence !== attempt) return;
			failedWakeTitle = undefined;
			showFeedback(success);
		} catch {
			if (wakeSequence !== attempt) return;
			failedWakeTitle = title;
			showFeedback(t.wakeError);
		}
	}
	function reset(): void {
		generation++;
		wakeSequence++;
		filterScope++;
		filterLoaded = false;
		filterSaving = false;
		autoSaving = false;
		supportsAutoValidation = false;
		autoCheck.disabled = false;
		autoSettings.hidden = true;
		filter = "all";
		requesting = false;
		saving = false;
		selected = undefined;
		detail = undefined;
		pages = undefined;
		signature = "";
		followUp = "";
		answer = "";
		openDiscussion = false;
		failedWakeTitle = undefined;
		unconfirmedWrite = undefined;
		showFeedback();
		content.replaceChildren(node("p", t.loading, "notice"));
		chain = false;
		pendingLabel = undefined;
		syncFilterButtons();
		updatePending(0);
	}
	async function refresh(visible: boolean): Promise<void> {
		if (requesting || saving) return;
		requesting = true;
		const origin = generation;
		try {
			const [pending, auto] = await Promise.all([
				host.call<QuestionPage>("questions"),
				visible
					? host.call<{ enabled: boolean }>("question_auto_validation").catch(() => undefined)
					: undefined,
			]);
			if (generation !== origin) return;
			if (auto && !autoSaving) {
				supportsAutoValidation = true;
				autoCheck.checked = auto.enabled;
				autoSettings.hidden = false;
				syncFilterButtons();
			}
			updatePending(pending.pending);
			if (!visible) return;
			if (selected) {
				const latest = await host.call<QuestionDetail>("question", { questionId: selected });
				if (generation !== origin) return;
				if (latest.archived) {
					navigate();
					return;
				}
				// Keep older pages already opened in this detail view when polling brings new messages.
				if (detail && (detail.events.length > 30 || (!detail.more && latest.more))) {
					const first = latest.events[0]?.position ?? Infinity;
					latest.events = [...detail.events.filter((event) => event.position < first), ...latest.events];
					latest.more = detail.more;
				}
				const next = JSON.stringify(latest);
				if (next !== signature) {
					if (detail && (detail.lifecycle !== latest.lifecycle || detail.revision !== latest.revision))
						answer = "";
					detail = latest;
					signature = next;
					renderDetail();
				}
				return;
			}
			const [validated, automatic, cancelled, settings] = await Promise.all([
				host.call<QuestionPage>(
					"questions",
					supportsAutoValidation ? { status: "manual" } : { validated: true },
				),
				supportsAutoValidation
					? host.call<QuestionPage>("questions", { status: "automatic" })
					: { items: [], pending: pending.pending, more: false },
				host.call<QuestionPage>("questions", { status: "cancelled" }),
				filterLoaded
					? undefined
					: host.call<{ filter: QuestionFilter }>("question_filter").catch(() => undefined),
			]);
			if (generation !== origin) return;
			const restored = !filterLoaded && settings !== undefined;
			if (restored) {
				filter = settings.filter;
				filterLoaded = true;
				syncFilterButtons();
			}
			const next = JSON.stringify([pending, validated, automatic, cancelled]);
			if (next === signature && !restored) return;
			pages = [
				pending,
				validated,
				automatic,
				{ ...cancelled, items: cancelled.items.filter((item) => item.status === "cancelled") },
			];
			signature = next;
			renderList();
		} catch {
			if (generation === origin && visible) showFeedback(t.loadError);
		} finally {
			if (generation === origin) requesting = false;
		}
	}
	function navigate(questionId?: string, notice?: string): void {
		if (saving) return;
		const origin = ++generation;
		requesting = false;
		selected = questionId;
		syncFilterButtons();
		detail = undefined;
		pages = undefined;
		signature = "";
		followUp = "";
		answer = "";
		openDiscussion = false;
		pendingLabel = undefined;
		showFeedback(failedWakeTitle ? t.wakeError : notice);
		content.replaceChildren(node("p", t.loading, "notice"));
		view.scrollTop = 0;
		void refresh(true).then(() => {
			if (generation === origin) content.querySelector<HTMLElement>("h2")?.focus();
		});
	}
	function renderList(): void {
		if (!pages) return;
		content.replaceChildren();
		const visible = [...pages.entries()].filter(
			([index, page]) => page.items.length > 0 && (filter === "all" || filter === listStates[index]),
		);
		if (!visible.length) {
			const message = filter === "all" ? t.empty : t.filteredEmpty;
			content.append(node("p", message, "notice"));
			return;
		}
		for (const [index, page] of visible) {
			const section = node("section", undefined, "questions-stack");
			const state = listStates[index];
			if (!state) continue;
			const caption = state === "automatic" ? t.filters.automatic : t[state];
			const heading = index ? caption : `${caption} · ${numbers.format(page.pending)}`;
			const sectionTitle = node("h2", heading);
			sectionTitle.tabIndex = -1;
			section.append(sectionTitle);
			if (index === 0 && page.pending > 1) {
				const switchLabel = node("label", undefined, "question-chain");
				const check = node("input");
				check.type = "checkbox";
				check.checked = chain;
				check.name = "chain-questions";
				check.onchange = () => {
					chain = check.checked;
				};
				switchLabel.append(check, node("span", t.chain));
				section.append(switchLabel);
			}
			const list = node("ul", undefined, "questions-list");
			for (const question of page.items) {
				const row = node("li");
				const control = button(
					formatQuestionTitle(question),
					() => navigate(question.id),
					"quiet question-row",
				);
				control.prepend(
					node(
						"span",
						question.status === "cancelled" ? "× " : question.validated ? "✓ " : "? ",
						"question-row-icon",
					),
				);
				control.append(time(question.createdAt, dates));
				row.append(control);
				list.append(row);
			}
			section.append(list);
			if (page.more) section.append(button(t.more, () => void moreRows(index, page.items)));
			content.append(section);
		}
	}
	async function moreRows(index: number, items: QuestionSummary[]): Promise<void> {
		const origin = generation;
		if (requesting || saving) return;
		requesting = true;
		try {
			const next = await host.call<QuestionPage>("questions", {
				status: index === 1 && !supportsAutoValidation ? "validated" : listQueries[index],
				before: items.at(-1)?.position,
			});
			if (generation !== origin || !pages) return;
			pages[index] = { ...next, items: [...items, ...next.items] };
			renderList();
		} catch {
			if (generation === origin) showFeedback(t.loadError);
		} finally {
			if (generation === origin) requesting = false;
		}
	}
	async function earlier(question: QuestionDetail): Promise<void> {
		const origin = generation;
		if (requesting || saving) return;
		requesting = true;
		try {
			const page = await host.call<QuestionDetail>("question", {
				questionId: question.id,
				before: question.events[0]?.position,
			});
			if (generation !== origin || !detail) return;
			detail = { ...detail, more: page.more, events: [...page.events, ...detail.events] };
			signature = JSON.stringify(detail);
			renderDetail();
		} catch {
			if (generation === origin) showFeedback(t.loadError);
		} finally {
			if (generation === origin) requesting = false;
		}
	}

	async function nextQuestion(question: QuestionDetail): Promise<string | undefined> {
		const next = await host.call<QuestionPage>("questions", { before: question.position });
		if (next.items[0]) return next.items[0].id;
		if (!next.pending) return undefined;
		return (await host.call<QuestionPage>("questions")).items.find(({ id }) => id !== question.id)?.id;
	}

	async function skipQuestion(question: QuestionDetail, control: HTMLButtonElement): Promise<void> {
		if (saving) return;
		const origin = generation;
		control.disabled = true;
		try {
			if (question.autoValidationDueAt !== undefined) {
				await host.call("defer_question_auto_validation", {
					questionId: question.id,
					lifecycle: question.lifecycle,
					revision: question.revision,
				});
			}
			const next = chain ? await nextQuestion(question).catch(() => undefined) : undefined;
			if (generation === origin) navigate(next);
		} catch {
			if (generation === origin) {
				showFeedback(t.saveError);
				void refresh(true);
			}
		} finally {
			if (generation === origin) control.disabled = false;
		}
	}

	async function write(
		question: QuestionDetail,
		input: z.output<typeof questionMutation>,
		control: HTMLButtonElement,
	) {
		if (saving) return;
		const origin = ++generation;
		// A prior wake must not replace feedback from this save.
		wakeSequence++;
		const key = JSON.stringify([question.id, question.lifecycle, question.revision, input]);
		if (unconfirmedWrite?.key !== key) unconfirmedWrite = { key, eventId: crypto.randomUUID() };
		const { eventId } = unconfirmedWrite;
		requesting = false;
		saving = true;
		const form = control.form;
		if (form) form.inert = true;
		control.disabled = true;
		showFeedback();
		let restoreFocus = false;
		try {
			const isFollowUp = input.kind === "follow_up";
			const saved = await host.call<PanelFollowUpResult>(
				isFollowUp ? "question_follow_up" : "question_write",
				{
					questionId: question.id,
					lifecycle: question.lifecycle,
					revision: question.revision,
					eventId,
					...(isFollowUp ? { body: input.body } : { input }),
				},
				isFollowUp ? 40_000 : undefined,
			);
			if (generation !== origin) return;
			unconfirmedWrite = undefined;
			if (input.kind === "validate" || input.kind === "cancel") {
				const notice = input.kind === "cancel" ? t.cancelSaved : t.answerSaved;
				void notify(formatQuestionTitle(saved), notice);
				const next = chain ? await nextQuestion(saved).catch(() => undefined) : undefined;
				if (generation !== origin) return;
				saving = false;
				navigate(next, notice);
				return;
			}
			detail = saved;
			signature = JSON.stringify(saved);
			if (input.kind === "follow_up") followUp = "";
			else answer = "";
			renderDetail();
			content.querySelector<HTMLElement>("h2")?.focus();
			if (!isFollowUp || saved.followUpReview) void notify(formatQuestionTitle(saved));
		} catch {
			if (generation === origin) {
				showFeedback(t.saveError);
				restoreFocus = true;
			}
		} finally {
			if (generation === origin) {
				saving = false;
				if (form) form.inert = false;
				control.disabled = false;
				if (restoreFocus) control.focus();
				void refresh(true);
			}
		}
	}
	function transcript(question: QuestionDetail): HTMLElement {
		const section = node("div", undefined, "questions-stack");
		if (question.more) section.append(button(t.older, () => void earlier(question)));
		for (const event of question.events) {
			if (event.kind !== "reply" && event.kind !== "follow_up") continue;
			const item = node("article", undefined, "question-message questions-stack");
			const author = node("div", undefined, "group");
			author.append(node("strong", event.kind === "reply" ? t.codex : t.you), time(event.at, dates));
			item.append(author, host.markdown(event.body ?? ""));
			section.append(item);
		}
		return section;
	}
	function discussion(question: QuestionDetail): HTMLElement {
		if (question.validated || question.status === "cancelled") {
			const details = node("details", undefined, "question-discussion");
			details.open = openDiscussion;
			details.ontoggle = () => {
				if (details.isConnected) openDiscussion = details.open;
			};
			details.append(node("summary", t.viewDiscussion), transcript(question));
			return details;
		}
		const section = node("section", undefined, "question-box questions-stack");
		section.append(node("h3", t.discussion), node("p", t.discussionHelp, "meta"), transcript(question));
		const form = node("form");
		const text = node("textarea");
		text.rows = 2;
		text.maxLength = 4000;
		text.value = followUp;
		text.dataset.questionDraft = "discussion";
		const send = button(t.ask);
		send.disabled = !followUp.trim();
		text.oninput = () => {
			followUp = text.value;
			send.disabled = !followUp.trim();
		};
		form.onsubmit = (event) => {
			event.preventDefault();
			if (followUp.trim()) void write(question, { kind: "follow_up", body: followUp.trim() }, send);
		};
		form.append(inputLabel(t.followUp, text), send);
		section.append(form);
		return section;
	}
	function choices(question: QuestionDetail, editable = false): HTMLElement {
		const group = node("fieldset", undefined, "question-choices");
		group.append(node("legend", t.options));
		if (editable) group.append(node("p", t.chooseToValidate, "meta"));
		for (const option of question.options) {
			const action = editable
				? node("button", undefined, "quiet question-choice")
				: node("div", undefined, "question-choice");
			if (action instanceof HTMLButtonElement) {
				action.type = "submit";
				action.formNoValidate = true;
				action.name = "option";
				action.value = String(option.position);
				action.dataset.questionOption = String(option.position);
			}
			const title = node("span", undefined, "questions-stack");
			const optionId = `question-option-${question.id}-${option.position}`;
			const label = node("strong", option.label);
			label.id = optionId;
			title.append(label);
			const detailIds: string[] = [];
			if (option.position === question.recommendedOption) {
				const recommended = node("span", t.recommended, "question-recommended");
				recommended.id = `${optionId}-recommended`;
				detailIds.push(recommended.id);
				title.append(recommended);
			}
			if (option.description) {
				const description = node("span", option.description, "question-choice-description");
				description.id = `${optionId}-description`;
				detailIds.push(description.id);
				title.append(description);
			}
			if (editable) {
				action.setAttribute("aria-labelledby", label.id);
				if (detailIds.length) action.setAttribute("aria-describedby", detailIds.join(" "));
			}
			action.append(title);
			group.append(action);
		}
		if (question.reason) {
			const reason = node("div", undefined, "question-reason questions-stack");
			reason.append(node("strong", t.reason), host.markdown(question.reason));
			group.append(reason);
		}
		return group;
	}

	function answerForm(question: QuestionDetail): HTMLElement {
		const form = node("form", undefined, "question-box question-answer");
		const heading = node("h3", t.answer);
		heading.id = "question-answer-title";
		form.setAttribute("aria-labelledby", heading.id);
		const text = node("textarea");
		text.rows = 2;
		text.maxLength = 4000;
		text.name = "answer";
		text.required = true;
		text.value = answer;
		text.dataset.questionDraft = "answer";
		const actions = node("div", undefined, "question-actions");
		const confirm = button(t.confirm, undefined, "primary");
		text.oninput = () => {
			answer = text.value;
			text.setCustomValidity("");
		};
		form.onsubmit = (event) => {
			event.preventDefault();
			const control = event.submitter;
			if (!(control instanceof HTMLButtonElement)) return;
			const option = control.dataset.questionOption;
			const body = answer.trim();
			if (!option && !body) {
				text.setCustomValidity(t.answerRequired);
				text.reportValidity();
				return;
			}
			void write(
				question,
				{ kind: "validate", option: option ? Number(option) : undefined, body: body || undefined },
				control,
			);
		};
		form.append(heading);
		if (question.options.length) form.append(choices(question, true));
		const skip = button(
			question.autoValidationDueAt === undefined ? t.skip : t.autoSkip,
			() => void skipQuestion(question, skip),
		);
		const cancel = button(t.cancel, () => void write(question, { kind: "cancel" }, cancel));
		actions.append(skip, cancel, confirm);
		form.append(inputLabel(t.personal, text), actions);
		return form;
	}

	function savedAnswer(question: QuestionDetail, decision: QuestionEvent): HTMLElement {
		const section = node("section", undefined, "question-box question-validated questions-stack");
		section.append(node("h3", decision.automatic ? t.automatic : t.savedAnswer), time(decision.at, dates));
		if (decision.automatic && question.autoValidationReason)
			section.append(node("p", question.autoValidationReason));
		const option = question.options.find((item) => item.position === decision.option);
		if (option) section.append(node("strong", option.label));
		if (decision.body) section.append(host.markdown(decision.body));
		return section;
	}
	function history(question: QuestionDetail): HTMLElement {
		const section = node("section", undefined, "questions-stack");
		section.append(node("h3", t.history));
		const list = node("ul", undefined, "questions-history");
		const add = (label: string, at: number, decision?: QuestionEvent) => {
			const item = node("li");
			const description = node("div", undefined, "questions-stack");
			description.append(node("span", label));
			if (decision) {
				const option = question.options.find((item) => item.position === decision.option);
				if (option) description.append(node("strong", option.label));
				if (decision.body) description.append(host.markdown(decision.body));
			}
			item.append(description, time(at, dates));
			list.append(item);
		};
		add(t.created, question.createdAt);
		for (const event of question.events) {
			if (event.kind === "validate") {
				add(
					event.automatic ? t.automatic : t.confirmation,
					event.at,
					event.id === question.decision?.id ? undefined : event,
				);
			}
			if (event.kind === "reopen") add(t.reopened, event.at);
			if (event.kind === "cancel") add(t.cancelledByYou, event.at);
		}
		section.append(list);
		return section;
	}
	function renderDetail(): void {
		if (!detail) return;
		const active = document.activeElement;
		const activeOption =
			active instanceof HTMLButtonElement && content.contains(active)
				? active.dataset.questionOption
				: undefined;
		const draft = active instanceof HTMLTextAreaElement ? active.dataset.questionDraft : undefined;
		const start = draft && active instanceof HTMLTextAreaElement ? active.selectionStart : 0;
		const end = draft && active instanceof HTMLTextAreaElement ? active.selectionEnd : 0;
		const question = detail;
		const top = node("header", undefined, "questions-stack");
		const state = question.status ?? (question.validated ? "validated" : "pending");
		const status = {
			pending: { label: t.pending, className: "question-state" },
			validated: {
				label: question.automatic ? t.automatic : t.confirmation,
				className: "question-state question-state-done",
			},
			cancelled: { label: t.cancelledByYou, className: "question-state question-state-cancelled" },
		}[state];
		const heading = node("h2", formatQuestionTitle(question));
		heading.tabIndex = -1;
		top.append(
			button(t.back, () => navigate()),
			node("span", status.label, status.className),
			time(question.createdAt, dates),
			heading,
		);
		pendingLabel =
			state === "pending" && chain
				? node("p", t.remaining(pendingCount, numbers.format(pendingCount)), "meta")
				: undefined;
		if (pendingLabel) top.append(pendingLabel);
		if (question.context) top.append(host.markdown(question.context));
		if (question.autoValidationDueAt !== undefined) {
			const deadline = node("p", `${t.autoAt} `, "meta");
			deadline.append(time(question.autoValidationDueAt, deadlineTimes));
			top.append(deadline);
		}
		content.replaceChildren(top);
		if (state !== "pending") {
			if (question.decision) content.append(savedAnswer(question, question.decision));
			if (question.options.length) {
				const details = node("details", undefined, "question-discussion");
				details.append(node("summary", t.options), choices(question));
				content.append(details);
			}
			const reopen = button(t.reopen, () => void write(question, { kind: "reopen" }, reopen));
			content.append(discussion(question), history(question), reopen);
		} else content.append(discussion(question), answerForm(question), history(question));
		if (draft) {
			const field = content.querySelector<HTMLTextAreaElement>(`[data-question-draft="${draft}"]`);
			field?.focus();
			field?.setSelectionRange(start, end);
		} else if (activeOption) {
			content.querySelector<HTMLButtonElement>(`button[data-question-option="${activeOption}"]`)?.focus();
		}
	}
	return { view, filterBar, reset, refresh, flushFilter: () => filterWrite };
}
