/** Sends a validation-only wake turn over Codex's local app-server control socket. */
import { lstat, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { z } from "zod";
import { startQuestionSignals } from "./question-signal.ts";
import { questionSignalReview } from "./questions-contract.ts";

const RPC_TIMEOUT_MS = 4000;
const socketResponse = z.object({ id: z.number(), result: z.unknown().optional() });
const loadedThread = z.object({ thread: z.object({ id: z.uuid(), status: z.object({ type: z.string() }) }) });
const startedTurn = z.object({ turn: z.object({ id: z.string() }) });

function sendToOwner(socketPath: string, version: string, threadId: string, scope: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = new WebSocket("ws://localhost/", {
			createConnection: () => connect(socketPath),
			handshakeTimeout: RPC_TIMEOUT_MS,
			maxPayload: 2 * 1024 * 1024,
		});
		const finish = (accepted: boolean) => {
			clearTimeout(timeout);
			socket.terminate();
			resolve(accepted);
		};
		const timeout = setTimeout(() => finish(false), RPC_TIMEOUT_MS);
		const send = (method: string, params: object, id?: number) =>
			socket.send(JSON.stringify({ id, method, params }));
		socket.once("error", () => finish(false));
		socket.once("close", () => finish(false));
		socket.once("open", () =>
			send(
				"initialize",
				{ clientInfo: { name: "session_tasks_signals", version }, capabilities: { experimentalApi: true } },
				1,
			),
		);
		socket.on("message", (wire) => {
			try {
				const response = socketResponse.safeParse(JSON.parse(wire.toString()));
				if (!response.success) return;
				const { id, result } = response.data;
				if (result === undefined) return finish(false);
				if (id === 1) {
					send("initialized", {});
					send("thread/read", { threadId, includeTurns: false }, 2);
				} else if (id === 2) {
					const loaded = loadedThread.safeParse(result);
					if (
						!loaded.success ||
						loaded.data.thread.id !== threadId ||
						loaded.data.thread.status.type !== "idle"
					)
						return finish(false);
					send(
						"turn/start",
						{
							threadId,
							input: [],
							toolOutput: {
								name: "session_tasks_questions_signal",
								namespace: "session_tasks",
								output: questionSignalReview(scope),
							},
						},
						3,
					);
				} else if (id === 3) finish(startedTurn.safeParse(result).success);
			} catch {
				finish(false);
			}
		});
	});
}

export function startCodexQuestionSignals(database: DatabaseSync, version: string): () => void {
	const socketPath =
		process.env.SESSION_TASKS_CODEX_SOCKET ??
		join(
			process.env.CODEX_HOME ?? join(homedir(), ".codex"),
			"app-server-control",
			"app-server-control.sock",
		);
	return startQuestionSignals(database, { host: "codex" }, async ({ threadId, scope }) => {
		if (!isAbsolute(socketPath) || !z.uuid().safeParse(threadId).success) return false;
		try {
			// Codex publishes a symlink to the Unix socket it actually owns.
			const endpoint = await realpath(socketPath);
			const socket = await lstat(endpoint);
			if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o077) !== 0)
				return false;
			return await sendToOwner(endpoint, version, threadId, scope);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	});
}
