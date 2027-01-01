import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const view = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/pi-ai-extension-view.js", import.meta.url).href;
registerHooks({ resolve: (spec, context, next) => (spec === "@earendil-works/pi-ai" ? { url: view, shortCircuit: true } : next(spec, context)) });

const {
	loadPermissions,
	normalizePermission,
	parseSimpleYaml,
	permissionDigest,
	pinPermission,
	verifyRoleGrantV2,
} = await import("../src/grants-v2.ts");
const {
	acquireSandboxLock,
	buildPermissionEnv,
	buildSandboxPolicy,
	createOpenShellRunner,
	buildRunScript,
	loadRunnerServiceUrls,
	roleSandboxName,
	sandboxSpecHash,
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
		OPENSHELL_RUNNER_STATE_DIR: process.env.OPENSHELL_RUNNER_STATE_DIR,
		OPENSHELL_SERVICE_URLS_FILE: process.env.OPENSHELL_SERVICE_URLS_FILE,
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
	process.env.OPENSHELL_RUNNER_STATE_DIR = join(root, "runner-state");
	process.env.OPENSHELL_SERVICE_URLS_FILE = join(root, "missing-service-urls.json");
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
			"egress:",
			"  - host: api.github.com",
			"    port: 443",
			"    protocol: rest",
			"    access: read-only",
		].join("\n"),
	);
	writeFileSync(
		join(permsDir, "castaway-api-read.yaml"),
		[
			"name: castaway-api-read",
			"provider: castaway-api",
		].join("\n"),
	);

	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/no grants\.json found/i,
	);

	writeGrants(agentsDir, { castaway: { roles: {} } });
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/not granted/i,
	);

	const catalog = loadPermissions(permsDir);
	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(catalog.get("castaway-repo-read")!)] } },
		},
	});
	const ok = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator");
	assert.deepEqual(ok.permissions.map((p) => p.name), ["castaway-repo-read"]);

	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: ["castaway-repo-read@not-a-sha"] } },
		},
	});
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/invalid pinned permission/i,
	);

	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(catalog.get("castaway-repo-read")!)] } },
		},
	});
	writeFileSync(
		join(permsDir, "castaway-repo-read.yaml"),
		[
			"name: castaway-repo-read",
			"egress:",
			"  - host: api.github.com",
			"    port: 443",
			"    protocol: rest",
			"    access: read-write",
		].join("\n"),
	);
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/changed since pinning/i,
	);

	const updatedCatalog = loadPermissions(permsDir);
	writeGrants(agentsDir, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(updatedCatalog.get("castaway-repo-read")!)] } },
		},
	});
	assert.equal(verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator").permissions[0]?.egress[0]?.access, "read-write");

	rmSync(join(permsDir, "castaway-repo-read.yaml"));
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator"),
		/unknown permission/i,
	);
});

test("v2 grants: runner-agnostic schema rejects mac/web blocks, mounts, and access+rules conflict", () => {
	assert.throws(() => normalizePermission({ name: "p", mac: { providers: ["a"] } }, "p"), /mac\/web/);
	assert.throws(() => normalizePermission({ name: "p", web: { providers: ["a"] } }, "p"), /mac\/web/);
	assert.throws(
		() => normalizePermission({ name: "p", mounts: [{ source: "/a", target: "/b" }] }, "p"),
		/bind mounts/,
	);
	assert.throws(
		() =>
			normalizePermission(
				{
					name: "p",
					egress: [{ host: "github.com", port: 443, access: "read-only", rules: [{ method: "GET", path: "/" }] }],
				},
				"p",
			),
		/both access and rules/,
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
	const repoYaml = "name: castaway-repo-read\negress:\n  - host: api.github.com\n    port: 443\n    protocol: rest\n    access: read-only\n";
	const apiYaml = "name: castaway-api-read\nproviders:\n  - castaway-api\n";
	writeFileSync(join(gitAgents, "permissions", "castaway-repo-read.yaml"), repoYaml);
	writeFileSync(join(gitAgents, "permissions", "castaway-api-read.yaml"), apiYaml);
	const repoDef = normalizePermission(parseSimpleYaml(repoYaml), "castaway-repo-read");
	const apiDef = normalizePermission(parseSimpleYaml(apiYaml), "castaway-api-read");

	writeGrants(gitAgents, {
		castaway: { roles: { "castaway/castaway-operator": { permissions: [pinPermission(repoDef)] } } },
	});
	execFileSync("git", ["-C", infraRepo, "add", "."], { stdio: "ignore" });
	execFileSync("git", ["-C", infraRepo, "commit", "-m", "initial grants"], { stdio: "ignore" });
	execFileSync("git", ["-C", infraRepo, "push", "-u", "origin", "main"], { stdio: "ignore" });

	writeGrants(gitAgents, {
		castaway: {
			roles: { "castaway/castaway-operator": { permissions: [pinPermission(repoDef), pinPermission(apiDef)] } },
		},
	});

	const fromOrigin = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator", { agentsDir: gitAgents });
	assert.deepEqual(fromOrigin.permissions.map((p) => p.name), ["castaway-repo-read"]);
	assert.match(fromOrigin.origin, /^origin\/main:/);

	const fromLocal = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator", {
		agentsDir: gitAgents,
		local: true,
	});
	assert.deepEqual(fromLocal.permissions.map((p) => p.name), ["castaway-repo-read", "castaway-api-read"]);
});

test("v2 grants: role lacking a wanted permission runs strictly with what is granted and uses deterministic persistent sandbox name", async (t) => {
	const { root, agentsDir, permsDir } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"castaway-operator": { description: "reads castaway", wants: ["castaway-repo-read", "castaway-api-read"] },
	});

	writeFileSync(
		join(permsDir, "castaway-repo-read.yaml"),
		[
			"name: castaway-repo-read",
			"egress:",
			"  - host: github.com",
			"    port: 443",
			"    protocol: rest",
			"    rules:",
			"      - method: GET",
			"        path: /bry-guy/castaway.git/**",
			"      - method: POST",
			"        path: /bry-guy/castaway.git/git-upload-pack",
			"    binaries:",
			"      - /usr/bin/git",
			"environment:",
			"  CASTAWAY_REPO: bry-guy/castaway",
		].join("\n"),
	);
	writeFileSync(join(permsDir, "castaway-api-read.yaml"), "name: castaway-api-read\nprovider: castaway-api\n");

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
	assert.equal(plans[0]!.sandboxName, roleSandboxName("castaway", "castaway/castaway-operator"));
	assert.ok(plans[0]!.sandboxName.length <= 19);
	assert.equal(plans[0]!.specHash.length, 16);
	assert.deepEqual(plans[0]!.providers, ["pi-web-anthropic"]);
	assert.match(plans[0]!.policyYaml, /method: POST/);
	assert.match(plans[0]!.policyYaml, /\/bry-guy\/castaway\.git\/git-upload-pack/);
	assert.equal(plans[0]!.environment.CASTAWAY_REPO, "bry-guy/castaway");
	assert.equal(plans[0]!.environment.CASTAWAY_API_URL, undefined);
});

test("v1 role still runs through pi-background while v2 role runs through OpenShell runner; no nesting; no background/followUp; serialized", async (t) => {
	const { root, agentsDir, permsDir } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"v1-dev": { description: "old v1 role", egress: ["github.com"] },
		"v2-op": { description: "new v2 role", wants: ["castaway-api-read"] },
	});

	writeFileSync(join(permsDir, "castaway-api-read.yaml"), "name: castaway-api-read\nprovider: castaway-api\n");

	saveSignedGrants({
		projects: { [project.id]: { name: project.name, roles: ["castaway/v1-dev"] } },
		sources: {},
	});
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

	const r1 = await tool.execute("1", { role: "castaway/v1-dev", task: "do v1", background: true }, undefined, undefined, ctx);
	assert.equal(bgCalls.length, 1);
	assert.equal(openshellPlans.length, 0);
	assert.match(r1.content[0].text, /Started castaway\/v1-dev/);

	await assert.rejects(
		() => tool.execute("2", { role: "castaway/v2-op", task: "bg", background: true }, undefined, undefined, ctx),
		/does not support background/i,
	);
	await assert.rejects(
		() => tool.execute("3", { role: "castaway/v2-op", task: "fu", session: "prev" }, undefined, undefined, ctx),
		/can't send a role run another message/i,
	);

	const [ra, rb] = await Promise.all([
		tool.execute("4", { role: "castaway/v2-op", task: "run A" }, undefined, undefined, ctx),
		tool.execute("5", { role: "castaway/v2-op", task: "run B" }, undefined, undefined, ctx),
	]);
	assert.equal(ra.content[0].text, "ok-v2");
	assert.equal(rb.content[0].text, "ok-v2");
	assert.equal(maxActive, 1);
	assert.deepEqual(openshellPlans[0]!.providers, ["pi-web-anthropic", "castaway-api"]);
	assert.equal(openshellPlans[0]!.environment.CASTAWAY_API_URL, "http://host.openshell.internal:8080");

	process.env.PI_ROLE = "castaway/v2-op";
	await assert.rejects(
		() => tool.execute("6", { role: "castaway/v2-op", task: "nested" }, undefined, undefined, ctx),
		/cannot start another role run/i,
	);
});

test("policy builder, runner service URLs override, specHash stability, and sandbox lock", async (t) => {
	const { root } = setupEnv(t);
	const perms = [
		{
			name: "repo-ro",
			providers: [],
			egress: [
				{
					host: "github.com",
					port: 443,
					protocol: "rest" as const,
					rules: [
						{ method: "GET", path: "/bry-guy/castaway.git/**" },
						{ method: "POST", path: "/bry-guy/castaway.git/git-upload-pack" },
					],
					binaries: ["/usr/bin/git"],
				},
			],
		},
		{
			name: "api-ro",
			providers: ["castaway-api"],
			egress: [],
		},
	];
	const yaml = buildSandboxPolicy(perms);
	assert.match(yaml, /host: github\.com/);
	assert.match(yaml, /method: GET/);
	assert.match(yaml, /path: "\/bry-guy\/castaway\.git\/git-upload-pack"/);
	assert.match(yaml, /enforcement: enforce/);

	const urlsFile = join(root, "service-urls.json");
	writeFileSync(urlsFile, JSON.stringify({ "castaway-api": { CASTAWAY_API_URL: "http://127.0.0.1:9090" } }));
	const urls = loadRunnerServiceUrls(urlsFile);
	const env = buildPermissionEnv(perms, urls);
	assert.equal(env.CASTAWAY_API_URL, "http://127.0.0.1:9090");

	const h1 = sandboxSpecHash({ image: "img:1", providers: ["b", "a"], policyYaml: yaml });
	const h2 = sandboxSpecHash({ image: "img:1", providers: ["a", "b"], policyYaml: yaml });
	const h3 = sandboxSpecHash({ image: "img:2", providers: ["a", "b"], policyYaml: yaml });
	assert.equal(h1, h2);
	assert.notEqual(h1, h3);

	const name = roleSandboxName("personal-finances", "personal-finances/finances-developer");
	assert.ok(name.length <= 19);
	assert.match(name, /^rl-[a-z0-9-]+$/);

	const unlock = acquireSandboxLock(name);
	unlock();
});

test("unified GitOps agents catalog: .agents/roles discovery and YAML list with colon", async (t) => {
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

	const role = loadRole(project, "castaway/castaway-operator", { fetch: false });
	assert.deepEqual(role.wants, ["castaway-api-read", "castaway-repo-read"]);

	execFileSync("git", ["-C", repo, "checkout", "-b", "feat/unmerged-role"], { stdio: "ignore" });
	writeFileSync(
		join(repo, ".agents", "roles", "unmerged-role.json"),
		JSON.stringify({ description: "unmerged", wants: ["castaway-api-read"] }),
	);
	execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
	execFileSync("git", ["-C", repo, "commit", "-m", "unmerged role"], { stdio: "ignore" });
	assert.throws(() => loadRole(project, "castaway/unmerged-role", { fetch: false }), /no \.agents\/roles\/unmerged-role\.json/);
	const prevRef = process.env.PI_ROLES_REF;
	process.env.PI_ROLES_REF = "feat/unmerged-role";
	try {
		const fromRef = loadRole(project, "castaway/unmerged-role", { fetch: false });
		assert.deepEqual(fromRef.wants, ["castaway-api-read"]);
	} finally {
		if (prevRef === undefined) delete process.env.PI_ROLES_REF;
		else process.env.PI_ROLES_REF = prevRef;
	}

	const pkgParsed = parseSimpleYaml("name: p\npackages:\n  - npm:@gotgenes/pi-anthropic-auth@3.4.4\n");
	assert.deepEqual(pkgParsed.packages, ["npm:@gotgenes/pi-anthropic-auth@3.4.4"]);
	const apiDef = normalizePermission(parseSimpleYaml("name: castaway-api-read\nproviders:\n  - castaway-api\n"), "castaway-api-read");
	assert.equal(permissionDigest(apiDef).length, 64);
});

test("openshell-runner: emits middlewares + npm egress, loads packages, and routes google-ai-ultra / antigravity", async (t) => {
	const { agentsDir } = setupEnv(t);
	const project = createProject("labrat");

	const agyYaml = [
		"name: agy",
		"providers:",
		"  - agy-google",
		"packages:",
		"  - git:github.com/bry-guy/pi-antigravity-bridge@0eeb82e6780d0dc4e7e76cb6d61639573d298270",
		"egress:",
		"  - host: oauth2.googleapis.com",
		"    port: 443",
		"    access: read-write",
		"    binaries:",
		"      - /usr/local/bin/agy",
		"      - /usr/local/bin/node",
		"middlewares:",
		"  - middleware: oauth",
		"    hosts:",
		"      - oauth2.googleapis.com",
		"    config:",
		"      login: agy",
	].join("\n");
	writeFileSync(join(agentsDir, "permissions", "agy.yaml"), `${agyYaml}\n`);
	const agyDef = normalizePermission(parseSimpleYaml(agyYaml), "agy");
	const agyPin = pinPermission(agyDef);
	writeGrants(agentsDir, {
		labrat: { roles: { "infra/infra-proposer": { permissions: [agyPin] } } },
	});

	const policy = buildSandboxPolicy([agyDef]);
	assert.match(policy, /host: registry\.npmjs\.org/);
	assert.match(policy, /allow_encoded_slash: true/);
	assert.match(policy, /network_middlewares:/);
	assert.match(policy, /middleware: oauth/);
	assert.match(policy, /- oauth2\.googleapis\.com/);
	assert.match(policy, /login: "agy"/);

	const plans: SandboxExecutionPlan[] = [];
	const ultraRunner = createOpenShellRunner({
		agentsDir,
		model: "google-ai-ultra/gemini-4-neon",
		executor: async (plan) => {
			plans.push(plan);
			return { status: "done", text: "ok", isError: false };
		},
	});
	await ultraRunner.run({ project: "labrat", role: "infra/infra-proposer", msg: "check", cwd: project.path });
	assert.equal(plans[0].provider, "google-ai-ultra");
	assert.equal(plans[0].model, "gemini-4-neon");
	assert.equal(plans[0].modelProvider, "pi-web-google-ai-ultra");
	assert.ok(plans[0].providers.includes("pi-web-google-ai-ultra"));
	assert.ok(plans[0].providers.includes("agy-google"));
	const script = buildRunScript(plans[0]);
	assert.match(script, / -e 'git:github\.com\/bry-guy\/pi-antigravity-bridge@0eeb82e6780d0dc4e7e76cb6d61639573d298270' /);
	assert.match(script, /--provider 'google-ai-ultra' --model 'gemini-4-neon'/);
	execFileSync("sh", ["-n", "-c", script]);
	const authB64 = script.match(/'([^']+)' \| base64 -d > \/tmp\/pi-agent\/auth\.json/)![1];
	assert.deepEqual(Object.keys(JSON.parse(Buffer.from(authB64, "base64").toString())), ["google-ai-ultra"]);
	assert.match(plans[0].policyYaml, /network_middlewares:/);

	const agyRunner = createOpenShellRunner({
		agentsDir,
		model: "antigravity/gemini-4-neon",
		executor: async (plan) => {
			plans.push(plan);
			return { status: "done", text: "ok", isError: false };
		},
	});
	await agyRunner.run({ project: "labrat", role: "infra/infra-proposer", msg: "check", cwd: project.path });
	assert.equal(plans[1].provider, "antigravity");
	assert.equal(plans[1].model, "gemini-4-neon");
	assert.equal(plans[1].modelProvider, "");
	assert.deepEqual(plans[1].providers, ["agy-google"]);
});

test("v2 grants: authority permissions parse and hash deterministically in catalog, and roles are forbidden from pinning them", (t) => {
	const { root, agentsDir, permsDir } = setupEnv(t);
	const project = makeProjectWithRoles(root, {
		"castaway-operator": { description: "reads castaway", wants: ["castaway-api-read"] },
	});

	const delegateYaml = [
		"name: authority-delegate",
		"description: Act as Bryan's delegate for routine low-risk approvals",
		"authority:",
		"  level: delegate",
		"  targets:",
		'    - "tau/pi:*"',
		'    - "mac/pi:*"',
		'    - "MAC/pi:*"',
		'  note: "Authorized delegate for routine, low-risk approvals."',
	].join("\n");
	const instructYaml = [
		"name: bunker-director-instruct",
		"authority:",
		"  level: instruct",
		"  targets:",
		'    - "mac/pi:swarm"',
		'  note: "Direct work instructions for Bunker tasks."',
	].join("\n");

	writeFileSync(join(permsDir, "authority-delegate.yaml"), `${delegateYaml}\n`);
	writeFileSync(join(permsDir, "bunker-director-instruct.yaml"), `${instructYaml}\n`);
	writeFileSync(join(permsDir, "castaway-api-read.yaml"), "name: castaway-api-read\nprovider: castaway-api\n");

	const catalog = loadPermissions(permsDir);
	const del = catalog.get("authority-delegate")!;
	assert.deepEqual(del.authority, {
		level: "delegate",
		targets: ["mac/pi:*", "tau/pi:*"],
		note: "Authorized delegate for routine, low-risk approvals.",
	});
	const ins = catalog.get("bunker-director-instruct")!;
	assert.deepEqual(ins.authority, {
		level: "instruct",
		targets: ["mac/pi:swarm"],
		note: "Direct work instructions for Bunker tasks.",
	});
	assert.notEqual(
		permissionDigest(del),
		permissionDigest({ ...del, authority: { ...del.authority!, note: "Changed note." } }),
	);

	writeGrants(agentsDir, {
		castaway: { roles: { "castaway/castaway-operator": { permissions: [pinPermission(catalog.get("castaway-api-read")!)] } } },
	});
	const okRole = verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator", { agentsDir, local: true });
	assert.deepEqual(okRole.permissions.map((p) => p.name), ["castaway-api-read"]);

	writeGrants(agentsDir, {
		castaway: { roles: { "castaway/castaway-operator": { permissions: [pinPermission(del)] } } },
	});
	assert.throws(
		() => verifyRoleGrantV2(project.id, project.name, "castaway/castaway-operator", { agentsDir, local: true }),
		/roles may not pin authority permission "authority-delegate"/,
	);

	for (const bad of [
		{ name: "bad-level", authority: { level: "admin", targets: ["mac/pi:*"], note: "ok" } },
		{ name: "bad-cc", authority: { level: "instruct", targets: ["mac/cc:*"], note: "ok" } },
		{ name: "bad-worker", authority: { level: "instruct", targets: ["worker:labrat"], note: "ok" } },
		{ name: "bad-glob", authority: { level: "instruct", targets: ["mac/pi:swarm*"], note: "ok" } },
		{ name: "bad-empty-targets", authority: { level: "instruct", targets: [], note: "ok" } },
		{ name: "bad-note-multiline", authority: { level: "instruct", targets: ["mac/pi:swarm"], note: "line1\nline2" } },
		{ name: "bad-note-empty", authority: { level: "instruct", targets: ["mac/pi:swarm"], note: "   " } },
	]) {
		assert.throws(() => normalizePermission(bad, bad.name));
	}
});
