/** Delivers a scoped wake signal while leaving acknowledgement to the owner. */
import type { DatabaseSync } from "node:sqlite";

const POLL_INTERVAL_MS = 1000;
const DELIVERY_LEASE_MS = 15_000;

type Recipient = { host: "codex" } | { host: "claude"; scope: string };
type Signal = { eventId: string; threadId: string; scope: string };
const current = `FROM question_signal s
	JOIN question_event e ON e.id=s.event_id
	JOIN managed_question q ON q.lifecycle=e.position AND q.id=e.question_id
	JOIN board b ON b.scope=q.scope
	WHERE s.sent=0 AND e.read_at IS NULL AND q.archived=0 AND e.kind='validate'`;
const scopeEvents = `SELECT e.id FROM question_event e JOIN question q ON q.id=e.question_id WHERE q.scope=?`;

export function startQuestionSignals(
	database: DatabaseSync,
	recipient: Recipient,
	send: (signal: Signal) => Promise<boolean>,
): () => void {
	const destination =
		recipient.host === "claude"
			? "b.scope=? AND b.thread_id LIKE 'claude:%'"
			: "b.thread_id NOT LIKE 'claude:%'";
	const args = recipient.host === "claude" ? [recipient.scope] : [];
	const select = database.prepare(`WITH pending AS (
		SELECT e.id AS eventId,b.thread_id AS threadId,q.scope,s.retry_at,e.position
		${current} AND ${destination})
		SELECT eventId,threadId,scope FROM pending p WHERE p.retry_at<=?
		AND NOT EXISTS (SELECT 1 FROM pending held WHERE held.scope=p.scope AND held.retry_at>?)
		ORDER BY p.retry_at,p.position DESC LIMIT 1`);
	const claim = database.prepare(`UPDATE question_signal SET retry_at=?
		WHERE retry_at<=? AND event_id IN (SELECT e.id ${current} AND q.scope=?)
		AND EXISTS (SELECT 1 ${current} AND e.id=? AND s.retry_at<=?)
		AND NOT EXISTS (SELECT 1 ${current} AND q.scope=? AND s.retry_at>?)`);
	const complete = database.prepare(`UPDATE question_signal SET sent=1
		WHERE retry_at=? AND event_id IN (${scopeEvents})`);
	let running = false;
	let stopped = false;
	let failed = false;
	const check = async (): Promise<void> => {
		if (running || stopped) return;
		running = true;
		try {
			const now = Date.now();
			const signal = select.get(...args, now, now) as Signal | undefined;
			if (!signal) return;
			const lease = now + DELIVERY_LEASE_MS;
			if (!claim.run(lease, now, signal.scope, signal.eventId, now, signal.scope, now).changes) return;
			if ((await send(signal)) && !stopped) complete.run(lease, signal.scope);
			failed = false;
		} catch {
			if (!failed) process.stderr.write('{"event":"question_signal_failed","level":"error"}\n');
			failed = true;
		} finally {
			running = false;
		}
	};
	const timer = setInterval(() => void check(), POLL_INTERVAL_MS).unref();
	return () => {
		stopped = true;
		clearInterval(timer);
	};
}
