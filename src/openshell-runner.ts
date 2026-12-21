// Mac OpenShell role runner extension (openshell-mac-plan.md Phase 2).
//
// Registers `Symbol.for("pi-role-runner.v1")` for v2-granted roles while handing v1 roles back to
// pi-background / pi-mounts. Sandboxes start one at a time until NVIDIA/OpenShell#5902 is fixed.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasV2GrantEntry, type PermissionDef, verifyRoleGrantV2 } from "./grants-v2.ts";
import type { HostRunner, WaitResult } from "./role-runs.ts";
import { loadRole } from "./roles.ts";
import { getProject, type Project } from "./store.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_IMAGE = "ghcr.io/bry-guy/pi-web:latest";
const DEFAULT_MODEL_PROVIDER = "pi-web-anthropic";
const DEFAULT_MODEL = "claude-haiku-4-5";
const DEFAULT_BINARIES = ["/usr/local/bin/node", "/usr/bin/curl"];

const BASE_READ_ONLY = ["/usr", "/lib", "/proc", "/dev/urandom", "/app", "/etc", "/var/log", "/bin", "/sbin"];
const BASE_READ_WRITE = ["/sandbox", "/tmp", "/dev/null"];

export interface SandboxExecutionPlan {
	sandboxName: string;
	image: string;
	model: string;
	providers: string[];
	policyYaml: string;
	driverConfigJson?: string;
	role: string;
	msg: string;
	cwd: string;
}

export type SandboxExecutor = (
	plan: SandboxExecutionPlan,
	opts: { signal?: AbortSignal; onUpdate?: (text: string) => void },
) => Promise<WaitResult>;

/** Build OpenShell policy YAML from a role's granted permissions. */
export function buildSandboxPolicy(permissions: PermissionDef[]): string {
	const ro = [...BASE_READ_ONLY];
	const rw = [...BASE_READ_WRITE];
	for (const p of permissions) {
		for (const m of p.mounts) {
			if (m.access === "read-write") {
				if (!rw.includes(m.target)) rw.push(m.target);
			} else {
				if (!ro.includes(m.target)) ro.push(m.target);
			}
		}
	}

	const lines: string[] = [
		"version: 1",
		"filesystem_policy:",
		"  include_workdir: true",
		"  read_only:",
		...ro.map((p) => `    - ${p}`),
		"  read_write:",
		...rw.map((p) => `    - ${p}`),
	];

	const egressEntries: { name: string; rule: PermissionDef["egress"][number] }[] = [];
	for (const p of permissions) {
		p.egress.forEach((rule, i) => {
			const safe = p.name.replace(/[^a-z0-9_-]/gi, "_");
			egressEntries.push({ name: egressEntries.length === 0 && i === 0 ? safe : `${safe}_${i}`, rule });
		});
	}

	if (egressEntries.length) {
		lines.push("network_policies:");
		for (const { name, rule } of egressEntries) {
			const bins = rule.binaries?.length ? rule.binaries : DEFAULT_BINARIES;
			lines.push(`  ${name}:`);
			lines.push(`    name: ${name}`);
			lines.push("    endpoints:");
			lines.push(`      - host: ${rule.host}`);
			lines.push(`        port: ${rule.port}`);
			lines.push(`        protocol: ${rule.protocol}`);
			if (rule.protocol === "rest") {
				lines.push(`        access: ${rule.access}`);
				lines.push("        enforcement: enforce");
			}
			lines.push("    binaries:");
			for (const b of bins) lines.push(`      - path: ${b}`);
		}
	}

	return `${lines.join("\n")}\n`;
}

/** Build a short role-context header describing granted mounts, endpoints, and providers. */
export function buildWorkerContext(role: string, permissions: PermissionDef[]): string {
	const lines = [`You are running inside an isolated OpenShell VM sandbox as role "${role}".`];
	const mounts = permissions.flatMap((p) => p.mounts);
	if (mounts.length) {
		lines.push("Mounted directories:");
		for (const m of mounts) lines.push(`- ${m.target} (${m.access})`);
	}
	const egress = permissions.flatMap((p) => p.egress);
	if (egress.length) {
		lines.push("Allowed network endpoints:");
		for (const e of egress) {
			const scheme = e.port === 443 ? "https" : "http";
			lines.push(`- ${scheme}://${e.host}:${e.port} (${e.protocol}, ${e.access})`);
		}
	}
	const providers = [...new Set(permissions.flatMap((p) => p.providers))];
	if (providers.length) {
		lines.push(
			`Attached gateway providers: ${providers.join(", ")}. Provider credentials are injected by the host proxy via placeholder env vars (never print env vars containing placeholders).`,
		);
	}
	return lines.join("\n");
}

/** Build VM driver bind-mount config JSON from a role's granted permissions. */
export function buildDriverConfig(permissions: PermissionDef[]): string | undefined {
	const mounts = permissions.flatMap((p) =>
		p.mounts.map((m) => ({
			source: m.source,
			target: m.target,
			read_only: m.access === "read-only",
		})),
	);
	if (!mounts.length) return undefined;
	return JSON.stringify({ vm: { bind_mounts: mounts } });
}

async function waitForSandboxReady(name: string, signal?: AbortSignal, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) throw new Error("Aborted while waiting for OpenShell sandbox");
		try {
			const { stdout } = await execFileAsync("openshell", ["sandbox", "list"], { timeout: 10_000 });
			if (stdout.split("\n").some((line) => line.includes(name) && line.includes("Ready"))) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`Timed out waiting for OpenShell sandbox ${name} to become Ready`);
}

/** Default executor: runs `openshell sandbox create` + `exec` + `delete` on the local Mac gateway. */
export const defaultSandboxExecutor: SandboxExecutor = async (plan, { signal, onUpdate }) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-openshell-"));
	const policyFile = join(dir, "policy.yaml");
	writeFileSync(policyFile, plan.policyYaml, { mode: 0o600 });

	const createArgs = ["sandbox", "create", "--name", plan.sandboxName, "--from", plan.image];
	for (const prov of plan.providers) createArgs.push("--provider", prov);
	if (plan.driverConfigJson) createArgs.push("--driver-config-json", plan.driverConfigJson);
	createArgs.push("--policy", policyFile, "--", "/bin/sh", "-c", "sleep 3600");

	onUpdate?.(`Starting OpenShell sandbox ${plan.sandboxName}…`);
	const createProc = spawn("openshell", createArgs, { stdio: ["ignore", "pipe", "pipe"] });
	let createErr = "";
	createProc.stderr.on("data", (d) => {
		createErr += String(d);
	});
	const createExited = new Promise<number | null>((resolve) => createProc.on("exit", resolve));

	try {
		await Promise.race([
			waitForSandboxReady(plan.sandboxName, signal),
			createExited.then((code) => {
				if (code !== 0) throw new Error(`openshell sandbox create failed (rc=${code}): ${createErr.trim()}`);
			}),
		]);

		onUpdate?.(`Running ${plan.role} in ${plan.sandboxName}…`);
		const promptB64 = Buffer.from(plan.msg, "utf8").toString("base64");
		const roleB64 = Buffer.from(plan.role, "utf8").toString("base64");
		const script = [
			"set -eu",
			"mkdir -p /tmp/pi-agent",
			'cat > /tmp/pi-agent/auth.json <<\'EOF\'\n{"anthropic":{"type":"oauth","access":"sk-ant-oat01-openshell","refresh":"unused","expires":4102444800000}}\nEOF',
			`printf '%s' '${promptB64}' | base64 -d > /tmp/pi-agent/prompt.txt`,
			`export PI_ROLE="$(printf '%s' '${roleB64}' | base64 -d)"`,
			"export PI_CODING_AGENT_DIR=/tmp/pi-agent",
			"export PI_ANTHROPIC_PLACEHOLDER_FILE=/tmp/pi-agent/placeholder",
			`exec /app/node_modules/.bin/pi --no-session -e /app/server/extensions/openshell-oauth.js --provider anthropic --model '${plan.model}' -p "$(cat /tmp/pi-agent/prompt.txt)" </dev/null`,
		].join("\n");

		try {
			const { stdout, stderr } = await execFileAsync(
				"openshell",
				["sandbox", "exec", "-n", plan.sandboxName, "--no-login-shell", "--", "/bin/sh", "-c", script],
				{ timeout: 15 * 60_000, maxBuffer: 10 * 1024 * 1024, signal },
			);
			const text = stdout.trim() || stderr.trim() || "(no output)";
			return { status: "done", text, isError: false };
		} catch (err: any) {
			const out = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join("\n").trim();
			return { status: "error", text: out || "OpenShell role run failed", isError: true };
		}
	} finally {
		try {
			createProc.kill("SIGTERM");
		} catch {}
		try {
			await execFileAsync("openshell", ["sandbox", "delete", plan.sandboxName], { timeout: 30_000 });
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	}
};

export interface OpenShellRunnerOptions {
	executor?: SandboxExecutor;
	grantsFile?: string;
	permsDir?: string;
	image?: string;
	modelProvider?: string;
	model?: string;
	lookupProject?: (name: string) => Project | undefined;
}

/** Create the HostRunner for v2-granted Mac OpenShell role runs. */
export function createOpenShellRunner(opts: OpenShellRunnerOptions = {}): HostRunner {
	const executor = opts.executor ?? defaultSandboxExecutor;
	const lookupProject = opts.lookupProject ?? getProject;
	// Serialize sandbox starts/runs until NVIDIA/OpenShell#5902 is fixed.
	let queue: Promise<unknown> = Promise.resolve();
	const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = queue.then(fn, fn);
		queue = next.then(
			() => {},
			() => {},
		);
		return next;
	};

	return {
		followUps: false,
		handles(project, role) {
			if (hasV2GrantEntry(project.id, role, opts.grantsFile)) return true;
			try {
				const def = loadRole(project as Project, role, { fetch: false });
				return Array.isArray(def.wants);
			} catch {
				return false;
			}
		},
		async run(o) {
			if (o.background) throw new Error("OpenShell runner does not support background runs yet.");
			if (o.followUp) throw new Error("OpenShell runner does not support follow-up runs yet.");

			const project = lookupProject(o.project);
			if (!project) throw new Error(`Unknown project "${o.project}"`);

			// Re-verify signature, grant membership, permission existence, and pinned digests.
			const resolved = verifyRoleGrantV2(project.id, project.name, o.role, {
				grantsFile: opts.grantsFile,
				permsDir: opts.permsDir,
			});

			const modelProvider = opts.modelProvider ?? process.env.PI_OPENSHELL_MODEL_PROVIDER ?? DEFAULT_MODEL_PROVIDER;
			const providers = [...new Set([modelProvider, ...resolved.permissions.flatMap((p) => p.providers)])];
			const plan: SandboxExecutionPlan = {
				sandboxName: `role-${randomBytes(4).toString("hex")}`,
				image: opts.image ?? process.env.PI_OPENSHELL_IMAGE ?? DEFAULT_IMAGE,
				model: opts.model ?? process.env.PI_OPENSHELL_MODEL ?? DEFAULT_MODEL,
				providers,
				policyYaml: buildSandboxPolicy(resolved.permissions),
				driverConfigJson: buildDriverConfig(resolved.permissions),
				role: o.role,
				msg: `${buildWorkerContext(o.role, resolved.permissions)}\n\nTask:\n${o.msg}`,
				cwd: o.cwd,
			};

			return serialize(() => executor(plan, { signal: o.signal, onUpdate: o.onUpdate }));
		},
	};
}

export default function (_pi: ExtensionAPI) {
	const KEY = Symbol.for("pi-role-runner.v1");
	// Do not overwrite an existing host runner (e.g. pi-web's worker runner).
	if (!(globalThis as any)[KEY]) {
		(globalThis as any)[KEY] = createOpenShellRunner();
	}
}
