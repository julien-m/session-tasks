/** Verifies the panel URI advertised to a desktop that still holds an older server connection. */
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { expect, test } from "vitest";
import { createTaskMcp } from "../src/mcp-tools.ts";
import { QuickActions } from "../src/quick-actions.ts";
import { openDatabase, TaskRepository } from "../src/repository.ts";
import { TaskService } from "../src/task-service.ts";

test("the new catalog's panel URI opens on a connection from before the update", async () => {
	const database = openDatabase(":memory:");
	const repository = new TaskRepository(database);
	const current = createTaskMcp(
		new TaskService(repository),
		"<main>Current panel</main>",
		"0.13.1",
		new QuickActions(database, repository, { list: () => [], forThread: () => undefined }),
	);
	const previous = new McpServer({ name: "session-tasks", version: "0.12.1" });
	const stableUri = "ui://session-tasks/tasks.html";
	previous.registerResource("Existing panel", stableUri, {}, (uri) => ({
		contents: [{ uri: uri.href, text: "<main>Existing panel</main>" }],
	}));
	const [currentClientTransport, currentServerTransport] = InMemoryTransport.createLinkedPair();
	const [previousClientTransport, previousServerTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "catalog", version: "1.0.0" });
	const heldConnection = new Client({ name: "held-connection", version: "1.0.0" });
	await Promise.all([current.connect(currentServerTransport), previous.connect(previousServerTransport)]);
	try {
		await Promise.all([
			client.connect(currentClientTransport),
			heldConnection.connect(previousClientTransport),
		]);
		const { tools } = await client.listTools();
		const opener = tools.find(({ name }) => name === "open_session_tasks");
		const ui = opener?._meta?.ui as { resourceUri?: string } | undefined;
		const uri = ui?.resourceUri ?? "";
		const read = await heldConnection.readResource({ uri });
		expect(read.contents[0]).toMatchObject({ uri: stableUri, text: "<main>Existing panel</main>" });
		for (const url of [uri, "ui://session-tasks/tasks-0.13.0.html", "ui://session-tasks/tasks-0.13.1.html"]) {
			const resource = await client.readResource({ uri: url });
			expect(resource.contents[0]).toMatchObject({ uri: url, text: "<main>Current panel</main>" });
		}
		await expect(client.readResource({ uri: "ui://session-tasks/tasks-0.13.2.html" })).rejects.toThrow();
	} finally {
		await Promise.all([client.close(), heldConnection.close(), current.close(), previous.close()]);
		database.close();
	}
});
