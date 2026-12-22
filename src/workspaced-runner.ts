import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { hasV2GrantEntry } from "./grants-v2.ts";
import type { HostRunner, WaitResult } from "./role-runs.ts";
import { loadRole } from "./roles.ts";
import { getProject, type Project } from "./store.ts";

const DEFAULT_READY_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 1_500;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export interface WorkspacedGrant {
	name: string;
	role?: string;
	provider?: string;
	repos?: string[];
	description?: string;
	providers?: string[];
	egress?: Array<{ host: string; port: number; access?: string; rules?: Array<{ method: string; path: string }> }>;
	environment?: Record<string, string>;
}

export interface WorkspacedWorkspace {
	name: string;
	repository?: string | null;
	grant?: string;
	provider?: string;
	phase?: string;
	state?: string;
	ready?: boolean;
	problem?: { reason?: string; message?: string; fatal?: boolean } | null;
}

export interface RemoteRoleGrantMatch {
	project: string;
	role: string;
	grant: WorkspacedGrant;
	workspaceProject: string;
	workspaceName: string;
}

export interface WorkspacedClientOptions {
	url: string;
	token?: string;
	fetchImpl?: typeof globalThis.fetch;
	readyTimeoutMs?: number;
	pollMs?: number;
	callTimeoutMs?: number;
}

export interface TurnStreamCallbacks {
	signal?: AbortSignal;
	onStatus?: (msg: string) => void;
	onTextDelta?: (delta: string) => void;
	onThinkingDelta?: (delta: string) => void;
	onToolStart?: (evt: { toolId?: string; name?: string; argsSummary?: string }) => void;
	onToolEnd?: (evt: { toolId?: string; ok?: boolean; output?: string; meta?: string }) => void;
}

export interface RemoteTurnResult extends WaitResult {
	sessionId: string;
	workspaceName: string;
}

export function hasLocalOpenShell(env: NodeJS.ProcessEnv = process.env): boolean {
	const pathValue = env.PATH ?? "";
	if (!pathValue) return false;
	for (const dir of pathValue.split(delimiter)) {
		if (!dir) continue;
		try {
			accessSync(join(dir, "openshell"), constants.X_OK);
			return true;
		} catch {}
	}
	return false;
}

export function shouldUseRemoteRunner(opts: {
	remote?: boolean;
	localRunner?: boolean;
	env?: NodeJS.ProcessEnv;
} = {}): boolean {
	if (opts.remote) return true;
	if (opts.localRunner) return false;
	const env = opts.env ?? process.env;
	const pref = String(env.WRIT_RUNNER ?? "").trim().toLowerCase();
	if (pref === "remote" || pref === "workspaced") return true;
	if (pref === "local" || pref === "openshell") return false;
	return Boolean(String(env.WORKSPACED_URL ?? "").trim()) && !hasLocalOpenShell(env);
}

export function resolveWorkspacedConfig(opts: {
	url?: string;
	token?: string;
	env?: NodeJS.ProcessEnv;
} = {}): { url: string; token?: string } {
	const env = opts.env ?? process.env;
	const url = String(opts.url ?? env.WORKSPACED_URL ?? "").trim().replace(/\/+$/, "");
	if (!url) {
		throw new Error("Remote runner requires WORKSPACED_URL (or --workspaced-url <url>).");
	}
	const token = String(opts.token ?? env.WORKSPACED_TOKEN ?? "").trim() || undefined;
	return { url, token };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Aborted"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function parseProjectFromRepoRef(repoRef: string, grantName: string): string | null {
	const prefix = "project:";
	const suffix = `-${grantName}`;
	if (!repoRef.startsWith(prefix) || !repoRef.endsWith(suffix)) return null;
	const project = repoRef.slice(prefix.length, -suffix.length);
	return project || null;
}

function finalReplyFromRecords(records: unknown): string {
	if (!Array.isArray(records)) return "";
	let lastUser = -1;
	for (let i = records.length - 1; i >= 0; i--) {
		if ((records[i] as any)?.role === "user") {
			lastUser = i;
			break;
		}
	}
	const turn = records.slice(lastUser + 1);
	for (let i = turn.length - 1; i >= 0; i--) {
		const rec = turn[i] as any;
		if (rec?.role === "assistant" && typeof rec.text === "string" && rec.text.trim()) {
			return rec.text.trim();
		}
	}
	return "";
}

async function readJsonSafe(res: Response): Promise<any> {
	const text = await res.text().catch(() => "");
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		return { raw: text };
	}
}

export function createWorkspacedClient(opts: WorkspacedClientOptions) {
	const baseUrl = opts.url.replace(/\/+$/, "");
	const token = opts.token?.trim() || undefined;
	const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
	const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
	const callTimeoutMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

	function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
		return {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...extra,
		};
	}

	async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
		const { timeoutMs, signal: callerSignal, headers, ...rest } = init;
		const effectiveTimeout = timeoutMs ?? callTimeoutMs;
		let signal = callerSignal;
		if (effectiveTimeout > 0) {
			const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
			signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
		}
		return fetchImpl(`${baseUrl}/v1${path}`, {
			...rest,
			...(signal ? { signal } : {}),
			headers: authHeaders((headers as Record<string, string> | undefined) ?? {}),
		});
	}

	async function callJson(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; ok: boolean; headers: Headers; body: any }> {
		const res = await call(path, init);
		const body = await readJsonSafe(res);
		return { status: res.status, ok: res.ok, headers: res.headers, body };
	}

	function workerPath(workspaceName: string, rest: string): string {
		return `/workspaces/${encodeURIComponent(workspaceName)}/api${rest}`;
	}

	async function listGrants(signal?: AbortSignal): Promise<WorkspacedGrant[]> {
		const res = await callJson("/grants", { signal });
		if (!res.ok) {
			throw new Error(`workspaced GET /v1/grants failed (${res.status}): ${res.body?.message || res.body?.error || "unavailable"}`);
		}
		return Array.isArray(res.body?.grants) ? res.body.grants : [];
	}

	async function listWorkspaces(detail = false, signal?: AbortSignal): Promise<WorkspacedWorkspace[]> {
		const res = await callJson(detail ? "/workspaces?detail=1" : "/workspaces", { signal });
		if (!res.ok) {
			throw new Error(`workspaced GET /v1/workspaces failed (${res.status}): ${res.body?.message || res.body?.error || "unavailable"}`);
		}
		return Array.isArray(res.body?.workspaces) ? res.body.workspaces : [];
	}

	async function listRoleGrants(projectFilter?: string, signal?: AbortSignal): Promise<RemoteRoleGrantMatch[]> {
		const grants = await listGrants(signal);
		const matches: RemoteRoleGrantMatch[] = [];
		for (const g of grants) {
			if (!g.role || g.provider !== "openshell" || !Array.isArray(g.repos)) continue;
			for (const ref of g.repos) {
				const project = parseProjectFromRepoRef(ref, g.name);
				if (!project) continue;
				if (projectFilter && project !== projectFilter) continue;
				const workspaceProject = `${project}-${g.name}`;
				matches.push({
					project,
					role: g.role,
					grant: g,
					workspaceProject,
					workspaceName: workspaceProject,
				});
			}
		}
		return matches.sort((a, b) => a.project.localeCompare(b.project) || a.role.localeCompare(b.role));
	}

	async function resolveRoleGrant(project: string, roleId: string, signal?: AbortSignal): Promise<RemoteRoleGrantMatch> {
		const grants = await listGrants(signal);
		const usable = grants.filter(
			(g) => g.role && g.provider === "openshell" && Array.isArray(g.repos) && g.repos.includes(`project:${project}-${g.name}`),
		);
		const grant = usable.find((g) => g.role === roleId);
		if (!grant) {
			const available = usable.map((g) => g.role).join(", ");
			throw new Error(
				`${roleId} is not granted to ${project} on workspaced${available ? ` (granted: ${available})` : ""}. Manage grants in infra/agents/grants.json.`,
			);
		}
		const workspaceProject = `${project}-${grant.name}`;
		return { project, role: roleId, grant, workspaceProject, workspaceName: workspaceProject };
	}

	async function waitWorkspaceReady(
		workspaceName: string,
		{ signal, onStatus }: { signal?: AbortSignal; onStatus?: (msg: string) => void } = {},
	): Promise<void> {
		const deadline = Date.now() + readyTimeoutMs;
		let attempts = 0;
		for (;;) {
			if (signal?.aborted) throw new Error("Aborted while waking remote workspace");
			const res = await callJson(`/workspaces/${encodeURIComponent(workspaceName)}/wake`, {
				method: "POST",
				signal,
			});
			if (res.ok) return;
			if (res.status === 503 && res.body?.error === "workspace_failed") {
				throw new Error(res.body?.message || res.body?.problem?.message || `Remote workspace ${workspaceName} failed to start`);
			}
			if (res.status === 503 && res.body?.error === "workspace_starting") {
				if (Date.now() >= deadline) {
					throw new Error(`Timed out waiting for remote workspace ${workspaceName} to become ready`);
				}
				attempts++;
				const retryAfterSec = Number(res.headers.get("retry-after"));
				const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
					? Math.min(Math.max(retryAfterSec * 1000, 500), 5_000)
					: pollMs;
				if (attempts === 1 || attempts % 3 === 0) {
					onStatus?.(`Waiting for remote OpenShell sandbox ${workspaceName} to start…`);
				}
				await sleepAbortable(waitMs, signal);
				continue;
			}
			throw new Error(`Could not wake remote workspace ${workspaceName} (${res.status}): ${res.body?.message || res.body?.error || "error"}`);
		}
	}

	async function sleepWorkspace(workspaceName: string, { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
		const res = await callJson(
			`/workspaces/${encodeURIComponent(workspaceName)}/sleep${force ? "?force=1" : ""}`,
			{ method: "POST", signal },
		);
		if (!res.ok) {
			throw new Error(`Could not stop remote workspace ${workspaceName} (${res.status}): ${res.body?.message || res.body?.error || "error"}`);
		}
	}

	async function deleteWorkspace(workspaceName: string, { purge = false, signal }: { purge?: boolean; signal?: AbortSignal } = {}): Promise<void> {
		const res = await callJson(
			`/workspaces/${encodeURIComponent(workspaceName)}${purge ? "?purge=1" : ""}`,
			{ method: "DELETE", signal },
		);
		if (!res.ok && res.status !== 404) {
			throw new Error(`Could not delete remote workspace ${workspaceName} (${res.status}): ${res.body?.message || res.body?.error || "error"}`);
		}
	}

	async function ensureRoleWorkspace(opts: {
		project: string;
		roleId: string;
		fresh?: boolean;
		signal?: AbortSignal;
		onStatus?: (msg: string) => void;
	}): Promise<{ match: RemoteRoleGrantMatch; action: "created" | "reused" | "recreated" }> {
		const match = await resolveRoleGrant(opts.project, opts.roleId, opts.signal);
		const workspaces = await listWorkspaces(false, opts.signal);
		let existing = workspaces.find(
			(w) => w.repository === `project:${match.workspaceProject}` || w.name === match.workspaceName,
		);

		if (existing) {
			if ((existing.grant || "default") !== match.grant.name) {
				throw new Error(`Remote workspace ${existing.name} runs under grant "${existing.grant}", expected "${match.grant.name}"`);
			}
			if (existing.provider && existing.provider !== "openshell") {
				throw new Error(`Remote workspace ${existing.name} is not an openshell sandbox (provider: ${existing.provider})`);
			}
		}

		let action: "created" | "reused" | "recreated" = "reused";
		if (existing && opts.fresh) {
			opts.onStatus?.(`Resetting remote OpenShell workspace ${existing.name}…`);
			await deleteWorkspace(existing.name, { purge: true, signal: opts.signal });
			existing = undefined;
			action = "recreated";
		}

		if (!existing) {
			if (action !== "recreated") action = "created";
			opts.onStatus?.(`Creating remote OpenShell workspace ${match.workspaceName} (grant: ${match.grant.name})…`);
			const created = await callJson("/workspaces", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ project: match.workspaceProject, grant: match.grant.name }),
				signal: opts.signal,
				timeoutMs: Math.max(callTimeoutMs, 120_000),
			});
			if (!created.ok) {
				throw new Error(`Could not create remote workspace ${match.workspaceName} (${created.status}): ${created.body?.message || created.body?.error || "error"}`);
			}
		} else {
			opts.onStatus?.(`Waking remote OpenShell workspace ${existing.name}…`);
		}

		await waitWorkspaceReady(match.workspaceName, { signal: opts.signal, onStatus: opts.onStatus });
		return { match, action };
	}

	async function stopRoleWorkspace(project: string, roleId: string, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<{ workspaceName: string; existed: boolean }> {
		const match = await resolveRoleGrant(project, roleId, opts.signal);
		const workspaces = await listWorkspaces(false, opts.signal);
		const existing = workspaces.find(
			(w) => w.repository === `project:${match.workspaceProject}` || w.name === match.workspaceName,
		);
		if (!existing) return { workspaceName: match.workspaceName, existed: false };
		if (existing.state !== "sleeping") {
			await sleepWorkspace(existing.name, { force: opts.force, signal: opts.signal });
		}
		return { workspaceName: existing.name, existed: true };
	}

	async function resetRoleWorkspace(project: string, roleId: string, opts: { signal?: AbortSignal } = {}): Promise<{ workspaceName: string; existed: boolean }> {
		const match = await resolveRoleGrant(project, roleId, opts.signal);
		const workspaces = await listWorkspaces(false, opts.signal);
		const existing = workspaces.find(
			(w) => w.repository === `project:${match.workspaceProject}` || w.name === match.workspaceName,
		);
		if (!existing) return { workspaceName: match.workspaceName, existed: false };
		await deleteWorkspace(existing.name, { purge: true, signal: opts.signal });
		return { workspaceName: existing.name, existed: true };
	}

	async function resolveRemoteModel(workspaceName: string, requestedModel: string, signal?: AbortSignal): Promise<string> {
		const res = await callJson(workerPath(workspaceName, "/models"), { signal });
		if (!res.ok || !Array.isArray(res.body?.models)) {
			return requestedModel.includes("/") ? requestedModel : `anthropic/${requestedModel}`;
		}
		const models: Array<{ id?: string }> = res.body.models;
		const exact = models.find((m) => m.id === requestedModel);
		if (exact?.id) return exact.id;
		if (!requestedModel.includes("/")) {
			const anthropic = models.find((m) => m.id === `anthropic/${requestedModel}`);
			if (anthropic?.id) return anthropic.id;
			const suffixed = models.find((m) => typeof m.id === "string" && m.id.endsWith(`/${requestedModel}`));
			if (suffixed?.id) return suffixed.id;
		}
		const available = models.map((m) => m.id).filter(Boolean).slice(0, 8).join(", ");
		throw new Error(`Unknown remote model "${requestedModel}" on ${workspaceName}${available ? ` (available: ${available})` : ""}`);
	}

	async function createSession(
		workspaceName: string,
		workspaceProject: string,
		opts: { name?: string; model?: string; agent?: string; kind?: string; signal?: AbortSignal; onStatus?: (msg: string) => void } = {},
	): Promise<{ sessionId: string; model?: string }> {
		let resolvedModel: string | undefined;
		if (opts.model) {
			resolvedModel = await resolveRemoteModel(workspaceName, opts.model, opts.signal);
		}
		const deadline = Date.now() + readyTimeoutMs;
		let sessionId = "";
		for (;;) {
			if (opts.signal?.aborted) throw new Error("Aborted while creating remote session");
			const res = await callJson(workerPath(workspaceName, `/projects/${encodeURIComponent(`pp-${workspaceProject}`)}/sessions`), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...(opts.name ? { name: opts.name } : {}),
					...(opts.agent ? { agent: opts.agent } : {}),
					...(opts.kind ? { kind: opts.kind } : {}),
				}),
				signal: opts.signal,
			});
			if (res.ok && typeof res.body?.id === "string" && res.body.id) {
				sessionId = res.body.id;
				break;
			}
			if (![404, 502, 503].includes(res.status) || Date.now() >= deadline) {
				throw new Error(`Could not create remote session on ${workspaceName} (${res.status}): ${res.body?.message || res.body?.error || "error"}`);
			}
			opts.onStatus?.(`Waiting for worker ${workspaceName} to initialize project folder…`);
			await sleepAbortable(pollMs, opts.signal);
		}

		if (resolvedModel) {
			const set = await callJson(workerPath(workspaceName, `/sessions/${encodeURIComponent(sessionId)}/model`), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: resolvedModel }),
				signal: opts.signal,
			});
			if (!set.ok) {
				throw new Error(`Could not set remote model ${resolvedModel} (${set.status}): ${set.body?.message || set.body?.error || "error"}`);
			}
		}
		return { sessionId, ...(resolvedModel ? { model: resolvedModel } : {}) };
	}

	async function stopSession(workspaceName: string, sessionId: string): Promise<void> {
		await call(workerPath(workspaceName, `/sessions/${encodeURIComponent(sessionId)}/stop`), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			timeoutMs: 10_000,
		}).catch(() => {});
	}

	async function getTranscript(workspaceName: string, sessionId: string, signal?: AbortSignal): Promise<{ streaming: boolean; records: any[] }> {
		const res = await callJson(workerPath(workspaceName, `/sessions/${encodeURIComponent(sessionId)}/transcript`), { signal });
		if (!res.ok) {
			throw new Error(`Could not read transcript for ${sessionId} (${res.status}): ${res.body?.message || res.body?.error || "error"}`);
		}
		return {
			streaming: Boolean(res.body?.streaming),
			records: Array.isArray(res.body?.records) ? res.body.records : [],
		};
	}

	async function pollTurnToCompletion(
		workspaceName: string,
		sessionId: string,
		priorUserCount: number,
		signal?: AbortSignal,
	): Promise<RemoteTurnResult> {
		for (;;) {
			if (signal?.aborted) {
				await stopSession(workspaceName, sessionId);
				return { status: "stopped", text: "Aborted", isError: true, sessionId, workspaceName };
			}
			const t = await getTranscript(workspaceName, sessionId, signal);
			const userCount = t.records.filter((r) => r?.role === "user").length;
			if (!t.streaming && userCount > priorUserCount) {
				const lastUserIdx = t.records.findLastIndex((r) => r?.role === "user");
				const turnRecords = t.records.slice(lastUserIdx + 1);
				const last = turnRecords.findLast((r) => ["assistant", "error", "tool"].includes(r?.role));
				if (last?.role === "error") {
					return { status: "error", text: String(last.text || "Remote role run failed"), isError: true, sessionId, workspaceName };
				}
				const reply = finalReplyFromRecords(t.records) || "(no output)";
				return { status: "done", text: reply, isError: false, sessionId, workspaceName };
			}
			await sleepAbortable(pollMs, signal);
		}
	}

	async function runTurn(
		workspaceName: string,
		sessionId: string,
		text: string,
		callbacks: TurnStreamCallbacks = {},
	): Promise<RemoteTurnResult> {
		const { signal, onTextDelta, onThinkingDelta, onToolStart, onToolEnd, onStatus } = callbacks;
		if (signal?.aborted) throw new Error("Aborted before sending message");

		// Snapshot prior user message count for safe reconnect/fallback polling.
		let priorUserCount = 0;
		try {
			const snap = await getTranscript(workspaceName, sessionId, signal);
			priorUserCount = snap.records.filter((r) => r?.role === "user").length;
		} catch {}

		const sseAbort = new AbortController();
		let abortedByCaller = false;
		let stopPromise: Promise<void> | null = null;
		const onCallerAbort = () => {
			abortedByCaller = true;
			stopPromise ??= stopSession(workspaceName, sessionId);
			sseAbort.abort();
		};
		signal?.addEventListener("abort", onCallerAbort, { once: true });

		try {
			// Subscribe to the worker's SSE stream before posting the message so no deltas are missed.
			const sseRes = await call(workerPath(workspaceName, "/events"), {
				method: "GET",
				headers: { accept: "text/event-stream" },
				signal: sseAbort.signal,
				timeoutMs: 0,
			});
			if (!sseRes.ok || !sseRes.body) {
				const errBody = await readJsonSafe(sseRes);
				throw new Error(`Could not open worker event stream (${sseRes.status}): ${errBody?.message || errBody?.error || "error"}`);
			}

			const sent = await callJson(workerPath(workspaceName, `/sessions/${encodeURIComponent(sessionId)}/message`), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text }),
				signal,
			});
			if (!sent.ok) {
				throw new Error(`Could not send message to ${sessionId} (${sent.status}): ${sent.body?.message || sent.body?.error || "error"}`);
			}

			const reader = sseRes.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			let assistantText = "";

			const processEvent = (evt: any): RemoteTurnResult | null => {
				if (!evt || evt.sessionId !== sessionId) return null;
				switch (evt.type) {
					case "text_delta":
						if (typeof evt.delta === "string") {
							assistantText += evt.delta;
							onTextDelta?.(evt.delta);
						}
						return null;
					case "thinking_delta":
						if (typeof evt.delta === "string") onThinkingDelta?.(evt.delta);
						return null;
					case "tool_start":
						onToolStart?.({ toolId: evt.toolId, name: evt.name, argsSummary: evt.argsSummary });
						return null;
					case "tool_end":
						onToolEnd?.({ toolId: evt.toolId, ok: evt.ok, output: evt.output, meta: evt.meta });
						return null;
					case "turn_end": {
						if (evt.willRetry) {
							onStatus?.("Retrying turn…");
							return null;
						}
						const reason = String(evt.reason || "done");
						if (reason === "done") {
							return { status: "done", text: assistantText.trim(), isError: false, sessionId, workspaceName };
						}
						if (reason === "stopped") {
							return { status: "stopped", text: assistantText.trim() || "Stopped", isError: true, sessionId, workspaceName };
						}
						const msg = String(evt.error || assistantText.trim() || "Remote role run failed");
						return { status: "error", text: msg, isError: true, sessionId, workspaceName };
					}
					default:
						return null;
				}
			};

			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					for (;;) {
						const sep = buf.indexOf("\n\n");
						const crlfSep = buf.indexOf("\r\n\r\n");
						let idx = -1;
						let skip = 2;
						if (sep >= 0 && (crlfSep < 0 || sep < crlfSep)) {
							idx = sep;
							skip = 2;
						} else if (crlfSep >= 0) {
							idx = crlfSep;
							skip = 4;
						}
						if (idx < 0) break;
						const frame = buf.slice(0, idx);
						buf = buf.slice(idx + skip);
						const dataLines: string[] = [];
						for (const line of frame.split(/\r?\n/)) {
							if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
						}
						if (!dataLines.length) continue;
						let evt: any;
						try {
							evt = JSON.parse(dataLines.join("\n"));
						} catch {
							continue;
						}
						const doneResult = processEvent(evt);
						if (doneResult) {
							if (doneResult.status === "done" && !doneResult.text) {
								try {
									const t = await getTranscript(workspaceName, sessionId, signal);
									doneResult.text = finalReplyFromRecords(t.records) || "(no output)";
								} catch {
									doneResult.text = "(no output)";
								}
							}
							return doneResult;
						}
					}
				}
			} catch (err) {
				if (abortedByCaller) {
					await stopPromise;
					return { status: "stopped", text: assistantText.trim() || "Aborted", isError: true, sessionId, workspaceName };
				}
				onStatus?.(`Event stream interrupted (${(err as Error).message}); polling transcript…`);
			} finally {
				await reader.cancel().catch(() => {});
			}

			if (abortedByCaller) {
				await stopPromise;
				return { status: "stopped", text: assistantText.trim() || "Aborted", isError: true, sessionId, workspaceName };
			}
			// SSE closed before turn_end (e.g. proxy idle drop): finish cleanly via transcript polling.
			return await pollTurnToCompletion(workspaceName, sessionId, priorUserCount, signal);
		} finally {
			signal?.removeEventListener("abort", onCallerAbort);
			sseAbort.abort();
		}
	}

	return {
		listGrants,
		listWorkspaces,
		listRoleGrants,
		resolveRoleGrant,
		waitWorkspaceReady,
		ensureRoleWorkspace,
		sleepWorkspace,
		deleteWorkspace,
		stopRoleWorkspace,
		resetRoleWorkspace,
		resolveRemoteModel,
		createSession,
		stopSession,
		getTranscript,
		runTurn,
	};
}

export interface WorkspacedRunnerOptions {
	url?: string;
	token?: string;
	model?: string;
	fetchImpl?: typeof globalThis.fetch;
	readyTimeoutMs?: number;
	pollMs?: number;
	agentsDir?: string;
	local?: boolean;
	lookupProject?: (name: string) => Project | undefined;
}

export function createWorkspacedRunner(opts: WorkspacedRunnerOptions = {}): HostRunner {
	const lookupProject = opts.lookupProject ?? getProject;
	return {
		followUps: true,
		handles(project, role) {
			if (hasV2GrantEntry(project.id, role, project.name, { agentsDir: opts.agentsDir, local: opts.local })) {
				return true;
			}
			try {
				const def = loadRole(project as Project, role, { fetch: false });
				return Array.isArray(def.wants);
			} catch {
				return false;
			}
		},
		async run(o) {
			if (o.background) throw new Error("Remote workspaced runner does not support background runs yet.");
			const project = lookupProject(o.project);
			const projectName = project?.name ?? o.project;
			const cfg = resolveWorkspacedConfig({ url: opts.url, token: opts.token });
			const client = createWorkspacedClient({
				url: cfg.url,
				token: cfg.token,
				fetchImpl: opts.fetchImpl,
				readyTimeoutMs: opts.readyTimeoutMs,
				pollMs: opts.pollMs,
			});

			const { match } = await client.ensureRoleWorkspace({
				project: projectName,
				roleId: o.role,
				signal: o.signal,
				onStatus: o.onUpdate,
			});

			let sessionId = o.followUp;
			if (!sessionId) {
				const created = await client.createSession(match.workspaceName, match.workspaceProject, {
					name: o.name,
					model: opts.model ?? process.env.PI_OPENSHELL_MODEL,
					agent: o.role,
					kind: "run",
					signal: o.signal,
					onStatus: o.onUpdate,
				});
				sessionId = created.sessionId;
			}

			const brief = o.cwd && o.cwd !== "."
				? `${o.msg}\n\n(Requested relative folder: ${o.cwd}. This run executes in the remote OpenShell sandbox workspace ${match.workspaceName}.)`
				: o.msg;

			o.onUpdate?.(`Running ${o.role} on remote sandbox ${match.workspaceName}…`);
			const result = await client.runTurn(match.workspaceName, sessionId, brief, {
				signal: o.signal,
				onStatus: o.onUpdate,
				onToolStart: (tool) => {
					if (tool.name) o.onUpdate?.(`${o.role}: ${tool.name}${tool.argsSummary ? ` ${tool.argsSummary}` : ""}`);
				},
			});
			return {
				status: result.status,
				text: `${o.role} run ${result.status} (session: ${result.sessionId}, workspace: ${result.workspaceName})\n\n${result.text}`,
				isError: result.isError,
			};
		},
	};
}
