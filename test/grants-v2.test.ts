import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// pi loads an extension with "@earendil-works/pi-ai" resolved to its extension view, the one that has `Type`.
const view = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/pi-ai-extension-view.js", import.meta.url).href;
registerHooks({ resolve: (spec, context, next) => (spec === "@earendil-works/pi-ai" ? { url: view, shortCircuit: true } : next(spec, context)) });

const {
	loadPermissions,
	normalizePermission,
	parseSimpleYaml,
	permissionDigest,
	pinPermission,
	resolvePermissionForTarget,
	verifyRoleGrantV2,
} = await import("../src/grants-v2.ts");
const {
	buildDriverConfig,
	buildSandboxPolicy,
	createOpenShellRunner,
} = await import("../src/openshell-runner.ts");
type SandboxExecutionPlan = import("../src/openshell-runner.ts").SandboxExecutionPlan;
const { registerRoleAgent } = await import("../src/role-agent.ts");
const { loadRole, saveSignedGrants, writeTrustAnchor } = await import("../src/roles.ts");
const { createProject } = await import("../src/store.ts");

function setupEnv(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-grants-v2-test-"));
	const prev = {
		PI_PROJECTS_DIR: process.env.PI_PROJECTS_DIR,
		PI_ROLES_FILE: process.env.PI_ROLES_FILE,
		PI_ROLES_ALLOWED_SIGNERS: process.env.PI_ROLES_ALLOWED_SIGNERS,
		PI_ROLES_SIGNING_KEY: process.env.PI_ROLES_SIGNING_KEY,
		AGENT_GRANTS_DIR: process.env.AGENT_GRANTS_DIR,
		AGENT_GRANTS_LOCAL: process.env.AGENT_GRANTS_LOCAL,
		PI_ROLE: process.env.PI_ROLE,
	};
	const key = join(root, "id_ed25519");
	execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", key]);

	const agentsDir = join(root, "agents");
	const permsDir = join(agentsDir, "permissions");

	process.env.PI_PROJECTS_DIR = join(root, "projects");
	process.env.PI_ROLES_FILE = join(root, "pi-roles.json");
	process.env.PI_ROLES_ALLOWED_SIGNERS = join(root, "allowed_signers");
	process.env.PI_ROLES_SIGNING_KEY = key;
	process.env.AGENT_GRANTS_DIR = agentsDir;
	delete process.env.AGENT_GRANTS_LOCAL;
	delete process.env.PI_ROLE;

	writeTrustAnchor(readFileSync(`${key}.pub`, "utf8").trim());
	mkdirSync(permsDir, { recursive: true });

	const prevHost = (globalThis as any)[Symbol.for("pi-role-runner.v1")];
	const prevBg = (globalThis as any)[Symbol.for("pi-background.v1")];

	t.after(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		if (prevHost === undefined) delete (globalThis as any)[Symbol.for("pi-role-runner.v1")];
		else (globalThis as any)[Symbol.for("pi-role-runner.v1")] = prevHost;
		if (prevBg === undefined) delete (globalThis as any)[Symbol.for("pi-background.v1")];
		else (globalThis as any)[Symbol.for("pi-background.v1")] = prevBg;
		rmSync(root, { recursive: true, force: true });
	});

	return { root, agentsDir, permsDir };
}

function writeGrants(agentsDir: string, projects: Record<string, { roles: Record<string, string[] | { permissions: string[] }> }>) {
	writeFileSync(join(agentsDir, "grants.json"), JSON.stringify({ version: 2, projects }, null, 2));
}

function makeProjectWithRoles(root: string, roleFiles: Record<string, object>) {
	const project = createProject("castaway");
	const origin = join(root, "origin-castaway.git");
	execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "ignore" });
	const work = join(root, "seed");
	execFileSync("git", ["clone", origin, work], { stdio: "ignore" });
	execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"]);
	execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
	mkdirSync(join(work, ".pi", "roles"), { recursive: true });
	for (const [name, obj] of Object.entries(roleFiles)) {
		writeFileSync(join(work, ".pi", "roles", `${name}.json`), JSON.stringify(obj, null, 2));
	}
	execFileSync("git", ["-C", work, "add", "."], { stdio: "ignore" });
	execFileSync("git", ["-C", work, "commit", "-m", "roles"], { stdio: "ignore" });
	execFileSync("git", ["-C", work, "push", "-u", "origin", "main"], { stdio: "ignore" });
	const repoDir = join(project.path, "repos", "castaway");
	execFileSync("git", ["clone", origin, repoDir], { stdio: "ignore" });
	return project;
}

function mountRoleAgent() {
	let tool: any;
	const pi: any = {
		on() {},
		appendEntry() {},
		registerTool(t: any) {
			tool = t;
		},
	};
	registerRoleAgent(pi);
	return tool;
}

test("v2 grants: missing catalog, ungranted, bad pin, unknown permission, and changed definition are all refused", async (t) => {
	const { root, agentsDir, permsDir } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"castaway-operator": { description: "reads castaway", wants: ["castaway-repo-read", "castaway-api-read"] },
	});

	writeFileSync(
		join(permsDir, "castaway-repo-read.yaml"),
		[
			"name: castaway-repo-read",
			"mount:",
			"  source: /Users/Shared/openshell-work/castaway",
			"  target: /workspace/castaway",
			"  access: read-only",
		].join("\n"),
	);
	writeFileSync(
		join(permsDir, "castaway-api-read.yaml"),
		[
			"name: castaway-api-read",
			"provider: castaway-api",
			"egress:",
			"  - host: host.openshell.internal",
			"    port: 8080",
			"    protocol: rest",
			"    access: read-only",
		].join("\n"),
	);

	// 1. Missing grants.json is refused.
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/no grants\.json found/i,
	);

	// 2. Ungranted role is refused.
	writeGrants(agentsDir, { castaway: { roles: {} } });
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/not granted/i,
	);

	// Valid pinned grant verifies cleanly.
	const catalog = loadPermissions(permsDir);
	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(catalog.get("castaway-repo-read")!)] } },
		},
	});
	const ok = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator");
	assert.deepEqual(ok.permissions.map((p) => p.name), ["castaway-repo-read"]);

	// 3. Invalid pin format is refused.
	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: ["castaway-repo-read@not-a-sha"] } },
		},
	});
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/invalid pinned permission/i,
	);

	// Restore valid pin, then mutate the permission file without re-pinning.
	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(catalog.get("castaway-repo-read")!)] } },
		},
	});
	writeFileSync(
		join(permsDir, "castaway-repo-read.yaml"),
		[
			"name: castaway-repo-read",
			"mount:",
			"  source: /Users/Shared/openshell-work/castaway",
			"  target: /workspace/castaway",
			"  access: read-write",
		].join("\n"),
	);
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/changed since pinning/i,
	);

	// Re-pinning with updated digest succeeds.
	const updatedCatalog = loadPermissions(permsDir);
	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(updatedCatalog.get("castaway-repo-read")!)] } },
		},
	});
	assert.equal(verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator").permissions[0]?.mounts[0]?.access, "read-write");

	// Unknown permission in grant is refused.
	rmSync(join(permsDir, "castaway-repo-read.yaml"));
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/unknown permission/i,
	);
});

test("v2 grants: git-backed catalog reads origin/main by default and ignores dirty local edits unless local=true", async (t) => {
	const { root } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"castaway-operator": { description: "reads castaway", wants: ["castaway-repo-read", "castaway-api-read"] },
	});

	const origin = join(root, "infra-origin.git");
	execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "ignore" });
	const infraRepo = join(root, "infra");
	execFileSync("git", ["clone", origin, infraRepo], { stdio: "ignore" });
	execFileSync("git", ["-C", infraRepo, "config", "user.email", "test@example.com"]);
	execFileSync("git", ["-C", infraRepo, "config", "user.name", "Test"]);

	const gitAgents = join(infraRepo, "agents");
	mkdirSync(join(gitAgents, "permissions"), { recursive: true });
	const repoYaml = "name: castaway-repo-read\nmount:\n  source: /Users/Shared/openshell-work/castaway\n  target: /workspace/castaway\n  access: read-only\n";
	const apiYaml = "name: castaway-api-read\nprovider: castaway-api\negress:\n  - host: host.openshell.internal\n    port: 8080\n    protocol: rest\n    access: read-only\n";
	writeFileSync(join(gitAgents, "permissions", "castaway-repo-read.yaml"), repoYaml);
	writeFileSync(join(gitAgents, "permissions", "castaway-api-read.yaml"), apiYaml);
	const repoDef = normalizePermission(parseSimpleYaml(repoYaml), "castaway-repo-read");
	const apiDef = normalizePermission(parseSimpleYaml(apiYaml), "castaway-api-read");

	// Push only castaway-repo-read to origin/main.
	writeGrants(gitAgents, {
		castaway: { roles: { "castaway/castaway-operator": { permissions: [pinPermission(repoDef)] } } },
	});
	execFileSync("git", ["-C", infraRepo, "add", "."], { stdio: "ignore" });
	execFileSync("git", ["-C", infraRepo, "commit", "-m", "initial grants"], { stdio: "ignore" });
	execFileSync("git", ["-C", infraRepo, "push", "-u", "origin", "main"], { stdio: "ignore" });

	// Locally widen grants.json without pushing to origin/main.
	writeGrants(gitAgents, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(repoDef), pinPermission(apiDef)] } },
		},
	});

	// Default read sees only origin/main (ignores dirty local widening).
	const fromOrigin = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator", { agentsDir: gitAgents });
	assert.deepEqual(fromOrigin.permissions.map((p) => p.name), ["castaway-repo-read"]);
	assert.match(fromOrigin.origin, /^origin\/main:/);

	// Explicit local: true reads working tree.
	const fromLocal = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator", {
		agentsDir: gitAgents,
		local: true,
	});
	assert.deepEqual(fromLocal.permissions.map((p) => p.name), ["castaway-repo-read", "castaway-api-read"]);
});

test("v2 grants: role lacking a wanted permission runs strictly with what is granted", async (t) => {
	const { root, agentsDir, permsDir } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"castaway-operator": { description: "reads castaway", wants: ["castaway-repo-read", "castaway-api-read"] },
	});

	writeFileSync(
		join(permsDir, "castaway-repo-read.yaml"),
		"name: castaway-repo-read\nmount:\n  source: /Users/Shared/openshell-work/castaway\n  target: /workspace/castaway\n  access: read-only\n",
	);
	writeFileSync(
		join(permsDir, "castaway-api-read.yaml"),
		"name: castaway-api-read\nprovider: castaway-api\negress:\n  - host: host.openshell.internal\n    port: 8080\n    protocol: rest\n    access: read-only\n",
	);

	const catalog = loadPermissions(permsDir);
	writeGrants(agentsDir, {
		castaway: { roles: { "castaway/castaway-operator": { permissions: [pinPermission(catalog.get("castaway-repo-read")!)] } } },
	});

	const plans: SandboxExecutionPlan[] = [];
	const runner = createOpenShellRunner({
		executor: async (plan) => {
			plans.push(plan);
			return { status: "done", text: "ran without api", isError: false };
		},
	});
	const res = await runner.run({
		project: project.name,
		role: "castaway/castaway-operator",
		msg: "check code",
		name: "castaway-operator: check code",
		cwd: ".",
		session: "s1",
		background: false,
	});
	assert.equal(res.status, "done");
	assert.equal(plans.length, 1);
	assert.deepEqual(plans[0]!.providers, ["pi-web-anthropic"]);
	assert.doesNotMatch(plans[0]!.policyYaml, /host\.openshell\.internal/);
	assert.match(plans[0]!.driverConfigJson!, /\/Users\/Shared\/openshell-work\/castaway/);
});

test("v1 role still runs through pi-background while v2 role runs through OpenShell runner; no nesting; no background/followUp; serialized", async (t) => {
	const { root, agentsDir, permsDir } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"v1-dev": { description: "old v1 role", egress: ["github.com"] },
		"v2-op": { description: "new v2 role", wants: ["castaway-api-read"] },
	});

	writeFileSync(
		join(permsDir, "castaway-api-read.yaml"),
		"name: castaway-api-read\nprovider: castaway-api\negress:\n  - host: host.openshell.internal\n    port: 8080\n    protocol: rest\n    access: read-only\n",
	);

	// Grant v1 role in pi-roles.json
	saveSignedGrants({
		projects: { [project.id]: { name: project.name, roles: ["castaway/v1-dev"] } },
		sources: {},
	});
	// Grant v2 role in GitOps agents/grants.json
	const catalog = loadPermissions(permsDir);
	writeGrants(agentsDir, {
		castaway: { roles: { "castaway/v2-op": { permissions: [pinPermission(catalog.get("castaway-api-read")!)] } } },
	});

	let active = 0;
	let maxActive = 0;
	const openshellPlans: SandboxExecutionPlan[] = [];
	const hostRunner = createOpenShellRunner({
		executor: async (plan) => {
			active++;
			maxActive = Math.max(maxActive, active);
			openshellPlans.push(plan);
			await new Promise((r) => setTimeout(r, 30));
			active--;
			return { status: "done", text: "ok-v2", isError: false };
		},
	});
	(globalThis as any)[Symbol.for("pi-role-runner.v1")] = hostRunner;

	const bgCalls: any[] = [];
	(globalThis as any)[Symbol.for("pi-background.v1")] = {
		start(o: any) {
			bgCalls.push(o);
			return { file: "/tmp/fake-v1.jsonl", pid: 0 };
		},
		runs() {
			return [];
		},
	};

	const tool = mountRoleAgent();
	const ctx: any = {
		cwd: project.path,
		sessionManager: { getSessionFile: () => "/tmp/parent.jsonl", getSessionId: () => "parent", getEntries: () => [] },
	};

	// v1 role falls through OpenShell runner to pi-background.
	const r1 = await tool.execute("1", { role: "castaway/v1-dev", task: "do v1", background: true }, undefined, undefined, ctx);
	assert.equal(bgCalls.length, 1);
	assert.equal(openshellPlans.length, 0);
	assert.match(r1.content[0].text, /Started castaway\/v1-dev/);

	// v2 role goes to OpenShell runner (and refuses background/followUp).
	await assert.rejects(
		() => tool.execute("2", { role: "castaway/v2-op", task: "bg", background: true }, undefined, undefined, ctx),
		/does not support background/i,
	);
	await assert.rejects(
		() => tool.execute("3", { role: "castaway/v2-op", task: "fu", session: "prev" }, undefined, undefined, ctx),
		/can't send a role run another message/i,
	);

	// Concurrent v2 runs are serialized one at a time (#5902).
	const [ra, rb] = await Promise.all([
		tool.execute("4", { role: "castaway/v2-op", task: "run A" }, undefined, undefined, ctx),
		tool.execute("5", { role: "castaway/v2-op", task: "run B" }, undefined, undefined, ctx),
	]);
	assert.equal(ra.content[0].text, "ok-v2");
	assert.equal(rb.content[0].text, "ok-v2");
	assert.equal(maxActive, 1);
	assert.deepEqual(openshellPlans[0]!.providers, ["pi-web-anthropic", "castaway-api"]);
	assert.match(openshellPlans[0]!.policyYaml, /access: read-only/);

	// No nesting: when PI_ROLE is set, role_agent refuses.
	process.env.PI_ROLE = "castaway/v2-op";
	await assert.rejects(
		() => tool.execute("6", { role: "castaway/v2-op", task: "nested" }, undefined, undefined, ctx),
		/cannot start another role run/i,
	);
});

test("policy and driver config builders produce expected YAML and bind_mounts JSON", () => {
	const perms = [
		{
			name: "repo-ro",
			providers: [],
			egress: [],
			mounts: [{ source: "/Users/Shared/openshell-work/castaway", target: "/workspace/castaway", access: "read-only" as const }],
		},
		{
			name: "api-ro",
			providers: ["castaway-api"],
			egress: [{ host: "host.openshell.internal", port: 8080, protocol: "rest" as const, access: "read-only" as const }],
			mounts: [],
		},
	];
	const yaml = buildSandboxPolicy(perms);
	assert.match(yaml, /read_only:[\s\S]*- \/workspace\/castaway/);
	assert.match(yaml, /host: host\.openshell\.internal/);
	assert.match(yaml, /access: read-only/);
	assert.match(yaml, /enforcement: enforce/);

	const cfg = JSON.parse(buildDriverConfig(perms)!);
	assert.deepEqual(cfg, {
		vm: {
			mounts: [{ source: "/Users/Shared/openshell-work/castaway", target: "/workspace/castaway", read_only: true }],
		},
	});
});

test("unified GitOps agents catalog: target-aware mac/web permissions, .agents/roles discovery, and fail-closed on web-only perm", async (t) => {
	const { root } = setupEnv(t);
	const project = createProject("castaway");
	const origin = join(root, "origin-castaway.git");
	execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "ignore" });
	const repo = join(project.path, "repos", "castaway");
	execFileSync("git", ["clone", origin, repo], { stdio: "ignore" });
	execFileSync("git", ["-C", repo, "config", "user.email", "t@t"], { stdio: "ignore" });
	execFileSync("git", ["-C", repo, "config", "user.name", "t"], { stdio: "ignore" });
	mkdirSync(join(repo, ".agents", "roles"), { recursive: true });
	writeFileSync(
		join(repo, ".agents", "roles", "castaway-operator.json"),
		JSON.stringify({ description: "harness-agnostic role", wants: ["castaway-api-read", "castaway-repo-read"] }),
	);
	execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
	execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
	execFileSync("git", ["-C", repo, "push", "-u", "origin", "main"], { stdio: "ignore" });

	// Harness-agnostic .agents/roles/ is discovered automatically.
	const role = loadRole(project, "castaway/castaway-operator", { fetch: false });
	assert.deepEqual(role.wants, ["castaway-api-read", "castaway-repo-read"]);

	// Create a unified agents/ directory with target-aware mac: / web: YAML permissions.
	const agentsDir = join(root, "infra", "agents");
	mkdirSync(join(agentsDir, "permissions"), { recursive: true });
	const apiYaml = [
		"name: castaway-api-read",
		"providers:",
		"  - castaway-api",
		"web:",
		"  egress:",
		"    - host: castaway-web.castaway.svc.cluster.local",
		"      port: 8080",
		"      protocol: rest",
		"      access: read-only",
		"mac:",
		"  egress:",
		"    - host: host.openshell.internal",
		"      port: 8080",
		"      protocol: rest",
		"      access: read-only",
		"  environment:",
		"    CASTAWAY_API_URL: http://host.openshell.internal:8080",
	].join("\n");
	const webOnlyYaml = [
		"name: homelab-k8s-read",
		"web:",
		"  egress:",
		"    - host: labrat-kube.openshell.svc.cluster.local",
		"      port: 8001",
		"      protocol: rest",
		"      access: read-only",
	].join("\n");
	writeFileSync(join(agentsDir, "permissions", "castaway-api-read.yaml"), apiYaml);
	writeFileSync(join(agentsDir, "permissions", "homelab-k8s-read.yaml"), webOnlyYaml);

	const apiDef = normalizePermission(parseSimpleYaml(apiYaml), "castaway-api-read");
	const webOnlyDef = normalizePermission(parseSimpleYaml(webOnlyYaml), "homelab-k8s-read");

	// Target resolution: Mac gets host.openshell.internal + env; web-only fails closed on Mac.
	const macResolved = resolvePermissionForTarget(apiDef, "mac");
	assert.equal(macResolved.egress[0]?.host, "host.openshell.internal");
	assert.equal(macResolved.environment.CASTAWAY_API_URL, "http://host.openshell.internal:8080");
	assert.throws(() => resolvePermissionForTarget(webOnlyDef, "mac"), /defined for "web" only/);

	// Write GitOps grants.json keyed by project name.
	writeGrants(agentsDir, {
		castaway: {
			roles: {
				"castaway/castaway-operator": { permissions: [pinPermission(apiDef)] },
				"castaway/web-only-role": { permissions: [pinPermission(webOnlyDef)] },
			},
		},
	});

	// Runner executes using agentsDir, resolves mac: block, and passes environment.
	const plans: SandboxExecutionPlan[] = [];
	const runner = createOpenShellRunner({
		agentsDir,
		executor: async (plan) => {
			plans.push(plan);
			return { status: "done", text: "ok-gitops", isError: false };
		},
	});
	const res = await runner.run({
		project: project.name,
		role: "castaway/castaway-operator",
		msg: "check week 11",
		name: "castaway-operator: check week 11",
		cwd: ".",
		session: "s-gitops",
		background: false,
	});
	assert.equal(res.status, "done");
	assert.equal(plans[0]?.project, "castaway");
	assert.match(plans[0]!.policyYaml, /host\.openshell\.internal/);
	assert.doesNotMatch(plans[0]!.policyYaml, /castaway-web\.castaway\.svc/);
	assert.equal(plans[0]!.environment.CASTAWAY_API_URL, "http://host.openshell.internal:8080");

	// Running a role granted a web-only permission fails closed on Mac.
	await assert.rejects(
		() =>
			runner.run({
				project: project.name,
				role: "castaway/web-only-role",
				msg: "k8s",
				name: "web-only",
				cwd: ".",
				session: "s2",
				background: false,
			}),
		/defined for "web" only/,
	);

	// List item with colon (e.g. npm:@pkg) parses as string, not YAML object.
	const pkgParsed = parseSimpleYaml("name: p\npackages:\n  - npm:@gotgenes/pi-anthropic-auth@3.4.4\n");
	assert.deepEqual(pkgParsed.packages, ["npm:@gotgenes/pi-anthropic-auth@3.4.4"]);
	assert.equal(permissionDigest(apiDef).length, 64);
});
