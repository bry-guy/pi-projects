import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createWorkspacedClient,
	createWorkspacedRunner,
	hasLocalOpenShell,
	resolveWorkspacedConfig,
	shouldUseRemoteRunner,
} from "../src/workspaced-runner.ts";

interface MockWorkspacedOptions {
	token?: string;
	grants?: any[];
	workspaces?: any[];
	wakeFailuresBeforeReady?: number;
	session404BeforeReady?: number;
	models?: Array<{ id: string }>;
	dropSseMidTurn?: boolean;
	failTurn?: string;
	retryOnce?: boolean;
}

async function startMockWorkspaced(t: test.TestContext, opts: MockWorkspacedOptions = {}) {
	const token = opts.token ?? "test-secret";
	const grants = opts.grants ?? [
		{ name: "default", anyProject: true },
		{
			name: "castaway-castaway-operator",
			role: "castaway/castaway-operator",
			provider: "openshell",
			repos: ["project:castaway-castaway-castaway-operator"],
			providers: ["castaway-api"],
			egress: [{ host: "castaway.local", port: 8080, access: "read-only" }],
		},
	];
	const workspaces: any[] = [...(opts.workspaces ?? [])];
	const models = opts.models ?? [{ id: "anthropic/claude-haiku-4-5" }, { id: "anthropic/claude-sonnet-4-5" }];
	const calls: Array<{ method: string; url: string; body?: any }> = [];
	const sseClients = new Set<http.ServerResponse>();
	const sessions = new Map<string, { model?: string; records: any[]; streaming: boolean }>();
	let wakeAttempts = 0;
	let sessionAttempts = 0;
	let sessionCounter = 0;

	function emitSse(evt: Record<string, unknown>) {
		const frame = `data: ${JSON.stringify(evt)}\n\n`;
		for (const res of sseClients) {
			try {
				res.write(frame);
			} catch {}
		}
	}

	const server = http.createServer(async (req, res) => {
		const url = req.url || "/";
		const method = req.method || "GET";
		if (token && req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}

		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		let body: any = undefined;
		if (rawBody) {
			try {
				body = JSON.parse(rawBody);
			} catch {
				body = rawBody;
			}
		}
		calls.push({ method, url, ...(body !== undefined ? { body } : {}) });

		const json = (status: number, data: unknown, headers: Record<string, string> = {}) => {
			res.writeHead(status, { "content-type": "application/json", ...headers });
			res.end(JSON.stringify(data));
		};

		if (method === "GET" && url === "/v1/grants") {
			return json(200, { grants });
		}
		if (method === "GET" && (url === "/v1/workspaces" || url === "/v1/workspaces?detail=1")) {
			return json(200, { workspaces });
		}
		if (method === "POST" && url === "/v1/workspaces") {
			const name = body?.project;
			workspaces.push({
				name,
				repository: `project:${name}`,
				grant: body?.grant,
				provider: "openshell",
				state: "starting",
				ready: false,
			});
			return json(201, { name });
		}

		const wakeMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/wake$/);
		if (method === "POST" && wakeMatch) {
			const name = decodeURIComponent(wakeMatch[1]!);
			const w = workspaces.find((x) => x.name === name);
			if (!w) return json(404, { error: "no_such_workspace" });
			wakeAttempts++;
			if (wakeAttempts <= (opts.wakeFailuresBeforeReady ?? 0)) {
				return json(503, { error: "workspace_starting", name }, { "retry-after": "0.05" });
			}
			w.state = "running";
			w.ready = true;
			return json(200, { ok: true });
		}

		const sleepMatch = url.match(/^\/v1\/workspaces\/([^/?]+)\/sleep(?:\?.*)?$/);
		if (method === "POST" && sleepMatch) {
			const name = decodeURIComponent(sleepMatch[1]!);
			const w = workspaces.find((x) => x.name === name);
			if (!w) return json(404, { error: "no_such_workspace" });
			w.state = "sleeping";
			w.ready = false;
			return json(200, { ok: true });
		}

		const deleteMatch = url.match(/^\/v1\/workspaces\/([^/?]+)(?:\?(.*))?$/);
		if (method === "DELETE" && deleteMatch) {
			const name = decodeURIComponent(deleteMatch[1]!);
			const idx = workspaces.findIndex((x) => x.name === name);
			if (idx >= 0) workspaces.splice(idx, 1);
			return json(200, { ok: true });
		}

		const modelsMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/models$/);
		if (method === "GET" && modelsMatch) {
			return json(200, { models });
		}

		const createSessionMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/projects\/([^/]+)\/sessions$/);
		if (method === "POST" && createSessionMatch) {
			sessionAttempts++;
			if (sessionAttempts <= (opts.session404BeforeReady ?? 0)) {
				return json(404, { error: "no_such_project" });
			}
			const id = `sess-${++sessionCounter}`;
			sessions.set(id, { records: [], streaming: false });
			return json(200, { id });
		}

		const setModelMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/sessions\/([^/]+)\/model$/);
		if (method === "POST" && setModelMatch) {
			const id = decodeURIComponent(setModelMatch[2]!);
			const s = sessions.get(id);
			if (!s) return json(404, { error: "no_such_session" });
			s.model = body?.model;
			return json(200, { ok: true, model: body?.model });
		}

		const transcriptMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/sessions\/([^/]+)\/transcript$/);
		if (method === "GET" && transcriptMatch) {
			const id = decodeURIComponent(transcriptMatch[2]!);
			const s = sessions.get(id);
			if (!s) return json(404, { error: "no_such_session" });
			return json(200, { sessionId: id, streaming: s.streaming, records: s.records });
		}

		const eventsMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/events$/);
		if (method === "GET" && eventsMatch) {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			res.write(": connected v1\n\n");
			sseClients.add(res);
			req.on("close", () => sseClients.delete(res));
			return;
		}

		const stopMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/sessions\/([^/]+)\/stop$/);
		if (method === "POST" && stopMatch) {
			const id = decodeURIComponent(stopMatch[2]!);
			const s = sessions.get(id);
			if (s) s.streaming = false;
			emitSse({ v: 1, sessionId: id, type: "turn_end", reason: "stopped" });
			return json(200, { ok: true });
		}

		const msgMatch = url.match(/^\/v1\/workspaces\/([^/]+)\/api\/sessions\/([^/]+)\/message$/);
		if (method === "POST" && msgMatch) {
			const id = decodeURIComponent(msgMatch[2]!);
			const s = sessions.get(id);
			if (!s) return json(404, { error: "no_such_session" });
			const promptText = String(body?.text || "");
			s.records.push({ role: "user", text: promptText });
			s.streaming = true;
			json(200, { ok: true });

			if (promptText.includes("WAIT_FOR_ABORT")) {
				setTimeout(() => {
					emitSse({ v: 1, sessionId: id, type: "text_delta", delta: "partial " });
				}, 15);
				return;
			}

			setTimeout(() => {
				emitSse({ v: 1, sessionId: "other-session", type: "text_delta", delta: "IGNORE_ME" });
				emitSse({ v: 1, sessionId: id, type: "tool_start", toolId: "t1", name: "bash", argsSummary: "curl /health" });
				emitSse({ v: 1, sessionId: id, type: "tool_end", toolId: "t1", ok: true, output: "ok", meta: "200" });
				if (opts.retryOnce) {
					emitSse({ v: 1, sessionId: id, type: "turn_end", reason: "errored", error: "transient", willRetry: true });
				}
				if (opts.dropSseMidTurn) {
					for (const client of sseClients) client.end();
					sseClients.clear();
					setTimeout(() => {
						s.records.push({ role: "assistant", text: `Recovered reply for: ${promptText}` });
						s.streaming = false;
					}, 30);
					return;
				}
				if (opts.failTurn) {
					s.records.push({ role: "error", text: opts.failTurn });
					s.streaming = false;
					emitSse({ v: 1, sessionId: id, type: "turn_end", reason: "errored", error: opts.failTurn });
					return;
				}
				const reply = `Reply for: ${promptText}`;
				emitSse({ v: 1, sessionId: id, type: "text_delta", delta: "Reply for: " });
				emitSse({ v: 1, sessionId: id, type: "text_delta", delta: promptText });
				s.records.push({ role: "assistant", text: reply });
				s.streaming = false;
				emitSse({ v: 1, sessionId: id, type: "turn_end", reason: "done" });
			}, 15);
			return;
		}

		json(404, { error: "not_found", url });
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as { port: number };
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	t.after(async () => {
		for (const client of sseClients) client.end();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { url: baseUrl, token, calls, workspaces, sessions };
}

test("runner selection: auto-detects remote on tau (WORKSPACED_URL without openshell), honors explicit overrides", (t) => {
	const binDir = mkdtempSync(join(tmpdir(), "writ-bin-test-"));
	t.after(() => rmSync(binDir, { recursive: true, force: true }));

	assert.equal(hasLocalOpenShell({ PATH: binDir }), false);
	assert.equal(
		shouldUseRemoteRunner({ env: { PATH: binDir, WORKSPACED_URL: "http://workspaced:3145" } }),
		true,
	);
	assert.equal(
		shouldUseRemoteRunner({ localRunner: true, env: { PATH: binDir, WORKSPACED_URL: "http://workspaced:3145" } }),
		false,
	);
	assert.equal(
		shouldUseRemoteRunner({ env: { PATH: binDir, WORKSPACED_URL: "http://workspaced:3145", WRIT_RUNNER: "local" } }),
		false,
	);

	// Create a fake executable openshell on PATH
	const bin = join(binDir, "openshell");
	writeFileSync(bin, "#!/bin/sh\nexit 0\n");
	chmodSync(bin, 0o755);
	assert.equal(hasLocalOpenShell({ PATH: binDir }), true);
	assert.equal(
		shouldUseRemoteRunner({ env: { PATH: binDir, WORKSPACED_URL: "http://workspaced:3145" } }),
		false,
	);
	assert.equal(
		shouldUseRemoteRunner({ remote: true, env: { PATH: binDir, WORKSPACED_URL: "http://workspaced:3145" } }),
		true,
	);
	assert.equal(
		shouldUseRemoteRunner({ env: { PATH: binDir, WORKSPACED_URL: "http://workspaced:3145", WRIT_RUNNER: "remote" } }),
		true,
	);
	assert.throws(() => resolveWorkspacedConfig({ env: {} }), /WORKSPACED_URL/);
});

test("workspaced client: creates workspace, polls starting/404, normalizes model, streams SSE deltas and tools", async (t) => {
	const mock = await startMockWorkspaced(t, {
		wakeFailuresBeforeReady: 2,
		session404BeforeReady: 1,
		retryOnce: true,
	});
	const client = createWorkspacedClient({
		url: mock.url,
		token: mock.token,
		pollMs: 20,
		readyTimeoutMs: 5_000,
	});

	const listed = await client.listRoleGrants();
	assert.equal(listed.length, 1);
	assert.equal(listed[0]?.project, "castaway");
	assert.equal(listed[0]?.role, "castaway/castaway-operator");

	await assert.rejects(
		() => client.resolveRoleGrant("castaway", "castaway/nonexistent"),
		/not granted to castaway on workspaced/,
	);

	const statuses: string[] = [];
	const ensured = await client.ensureRoleWorkspace({
		project: "castaway",
		roleId: "castaway/castaway-operator",
		onStatus: (s) => statuses.push(s),
	});
	assert.equal(ensured.action, "created");
	assert.equal(ensured.match.workspaceName, "castaway-castaway-castaway-operator");
	assert.ok(statuses.some((s) => s.includes("Creating remote OpenShell workspace")));

	const created = await client.createSession(ensured.match.workspaceName, ensured.match.workspaceProject, {
		name: "test run",
		model: "claude-haiku-4-5",
	});
	assert.equal(created.model, "anthropic/claude-haiku-4-5");
	assert.equal(mock.sessions.get(created.sessionId)?.model, "anthropic/claude-haiku-4-5");

	let streamed = "";
	const tools: string[] = [];
	const result = await client.runTurn(ensured.match.workspaceName, created.sessionId, "check health", {
		onTextDelta: (d) => {
			streamed += d;
		},
		onToolStart: (e) => tools.push(`start:${e.name}`),
		onToolEnd: (e) => tools.push(`end:${e.ok}`),
		onStatus: (s) => statuses.push(s),
	});
	assert.equal(result.status, "done");
	assert.equal(result.isError, false);
	assert.equal(result.text, "Reply for: check health");
	assert.equal(streamed, "Reply for: check health");
	assert.deepEqual(tools, ["start:bash", "end:true"]);
	assert.ok(statuses.some((s) => s.includes("Retrying")));
});

test("workspaced client: fresh purge, stop, reset, and grant mismatch refusal", async (t) => {
	const mock = await startMockWorkspaced(t, {
		workspaces: [
			{
				name: "castaway-castaway-castaway-operator",
				repository: "project:castaway-castaway-castaway-operator",
				grant: "castaway-castaway-operator",
				provider: "openshell",
				state: "running",
				ready: true,
			},
		],
	});
	const client = createWorkspacedClient({ url: mock.url, token: mock.token, pollMs: 20 });

	const stopped = await client.stopRoleWorkspace("castaway", "castaway/castaway-operator");
	assert.equal(stopped.existed, true);
	assert.equal(mock.workspaces[0]?.state, "sleeping");

	const fresh = await client.ensureRoleWorkspace({
		project: "castaway",
		roleId: "castaway/castaway-operator",
		fresh: true,
	});
	assert.equal(fresh.action, "recreated");
	assert.ok(mock.calls.some((c) => c.method === "DELETE" && c.url.includes("?purge=1")));

	const reset = await client.resetRoleWorkspace("castaway", "castaway/castaway-operator");
	assert.equal(reset.existed, true);
	assert.equal(mock.workspaces.length, 0);

	// Refuse workspace with mismatched grant
	mock.workspaces.push({
		name: "castaway-castaway-castaway-operator",
		repository: "project:castaway-castaway-castaway-operator",
		grant: "wrong-grant",
		provider: "openshell",
		state: "running",
		ready: true,
	});
	await assert.rejects(
		() => client.ensureRoleWorkspace({ project: "castaway", roleId: "castaway/castaway-operator" }),
		/runs under grant "wrong-grant"/,
	);
});

test("workspaced client: SSE drop falls back to transcript polling and abort sends stop", async (t) => {
	const dropMock = await startMockWorkspaced(t, { dropSseMidTurn: true });
	const dropClient = createWorkspacedClient({ url: dropMock.url, token: dropMock.token, pollMs: 20 });
	const { match } = await dropClient.ensureRoleWorkspace({ project: "castaway", roleId: "castaway/castaway-operator" });
	const { sessionId } = await dropClient.createSession(match.workspaceName, match.workspaceProject);
	const recovered = await dropClient.runTurn(match.workspaceName, sessionId, "recover me");
	assert.equal(recovered.status, "done");
	assert.equal(recovered.text, "Recovered reply for: recover me");

	const abortMock = await startMockWorkspaced(t);
	const abortClient = createWorkspacedClient({ url: abortMock.url, token: abortMock.token, pollMs: 20 });
	const ensured = await abortClient.ensureRoleWorkspace({ project: "castaway", roleId: "castaway/castaway-operator" });
	const sess = await abortClient.createSession(ensured.match.workspaceName, ensured.match.workspaceProject);
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 40);
	const aborted = await abortClient.runTurn(ensured.match.workspaceName, sess.sessionId, "WAIT_FOR_ABORT", {
		signal: ac.signal,
	});
	assert.equal(aborted.status, "stopped");
	assert.equal(aborted.isError, true);
	assert.ok(abortMock.calls.some((c) => c.method === "POST" && c.url.endsWith(`/sessions/${sess.sessionId}/stop`)));
});

test("createWorkspacedRunner: executes first turn and follow-up via HostRunner interface", async (t) => {
	const mock = await startMockWorkspaced(t);
	const runner = createWorkspacedRunner({
		url: mock.url,
		token: mock.token,
		pollMs: 20,
		lookupProject: () => ({ id: "p1", name: "castaway", path: "/tmp/castaway", repos: [], state: "active" }),
	});
	assert.equal(runner.followUps, true);

	const first = await runner.run({
		project: "castaway",
		role: "castaway/castaway-operator",
		msg: "first task",
		name: "castaway-operator: first task",
		cwd: ".",
		session: "caller-1",
		background: false,
	});
	assert.equal(first.status, "done");
	assert.equal(first.isError, false);
	assert.match(first.text, /Reply for: first task/);
	const sessionIdMatch = first.text.match(/session: (sess-\d+)/);
	assert.ok(sessionIdMatch);

	const follow = await runner.run({
		project: "castaway",
		role: "castaway/castaway-operator",
		msg: "second task",
		name: "castaway-operator: second task",
		cwd: ".",
		session: "caller-1",
		background: false,
		followUp: sessionIdMatch[1],
	});
	assert.equal(follow.status, "done");
	assert.match(follow.text, /Reply for: second task/);
	assert.equal(mock.sessions.size, 1);
});
