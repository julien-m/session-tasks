/** Reads local Codex project identities and current chat membership without modifying Codex state. */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type InstructionProject, instructionProjectId } from "./contract.ts";

export interface CodexProjects {
	list(): InstructionProject[];
	forThread(thread: string): string | undefined;
}

export interface LocalCodexProjects extends CodexProjects {
	/** Returns the closest matches, or undefined when the root or registry cannot be read. */
	projectsForRoot(root: string): InstructionProject[] | undefined;
}

interface RootAssignments {
	primary: Map<string, InstructionProject>;
	additional: Map<string, InstructionProject>;
}

function existingDirectory(path: unknown): string | undefined {
	if (typeof path !== "string" || !isAbsolute(path)) return undefined;
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

/** Use the host's declared project roots when a chat has no explicit project. */
export function localCodexProjects(
	path = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "state_5.sqlite"),
): LocalCodexProjects {
	function read<T>(query: (db: DatabaseSync) => T, fallback: T): T {
		try {
			const db = new DatabaseSync(path, { readOnly: true });
			try {
				return query(db);
			} finally {
				db.close();
			}
		} catch {
			return fallback;
		}
	}

	function projectsForRoot(root: string): InstructionProject[] | undefined {
		const canonical = existingDirectory(root);
		if (!canonical) return undefined;
		return read((db) => {
			// Older Codex registries have no declared roots and can still use explicit links.
			if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_roots'").get())
				return [];
			const projectsByRoot = new Map<string, RootAssignments>();
			for (const row of db
				.prepare(`SELECT p.id,p.name,r.path,r.position FROM project_roots r
				JOIN projects p ON p.id=r.project_id ORDER BY p.position,p.id`)
				.iterate()) {
				const registered = existingDirectory(row.path);
				const id = instructionProjectId.safeParse(row.id);
				if (!registered || !id.success || typeof row.name !== "string") continue;
				const projects = projectsByRoot.get(registered) ?? { primary: new Map(), additional: new Map() };
				const assignments = row.position === 0 ? projects.primary : projects.additional;
				assignments.set(id.data, { id: id.data, name: row.name });
				projectsByRoot.set(registered, projects);
			}
			let directory = canonical;
			for (;;) {
				const projects = projectsByRoot.get(directory);
				if (projects) return [...(projects.primary.size ? projects.primary : projects.additional).values()];
				const parent = dirname(directory);
				if (parent === directory) return [];
				directory = parent;
			}
		}, undefined);
	}

	return {
		projectsForRoot,
		list: () =>
			read(
				(db) =>
					db
						.prepare(`SELECT p.id,p.name,
							(SELECT COUNT(*) FROM threads t WHERE t.project_id=p.id) AS chatCount
							FROM projects p ORDER BY p.position,p.id`)
						.all()
						.filter(
							(row) => instructionProjectId.safeParse(row.id).success && typeof row.name === "string",
						) as unknown as InstructionProject[],
				[],
			),
		forThread(thread) {
			const threadProject = read((db) => {
				const row = db
					.prepare("SELECT p.id FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.id=?")
					.get(thread);
				const explicit = instructionProjectId.safeParse(row?.id);
				if (explicit.success) return { id: explicit.data };
				const workspace = db.prepare("SELECT cwd FROM threads WHERE id=?").get(thread);
				return typeof workspace?.cwd === "string" ? { root: workspace.cwd } : undefined;
			}, undefined);
			if (threadProject?.id) return threadProject.id;
			const candidates = threadProject?.root ? projectsForRoot(threadProject.root) : [];
			return candidates?.length === 1 ? candidates[0]?.id : undefined;
		},
	};
}
