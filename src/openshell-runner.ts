// Mac OpenShell role runner extension (openshell-mac-plan.md + unified infra/agents v2 catalog).
//
// Registers `Symbol.for("pi-role-runner.v1")` for v2-granted roles while handing v1 roles back to
// pi-background / pi-mounts. Sandboxes start one at a time until NVIDIA/OpenShell#5902 is fixed.
// When running inside Herdr (HERDR_ENV=1), mirrors live role output in a non-focus `🔒 <role>` tab
// inside the matching project's Herdr workspace so sandboxed runs are visible in the sidebar.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	hasV2GrantEntry,
	type PermissionDef,
	type ResolvedPermissionDef,
	resolvePermissionForTarget,
	verifyRoleGrantV2,
} from "./grants-v2.ts";
import type { HostRunner, WaitResult } from "./role-runs.ts";
import { loadRole } from "./roles.ts";
import { agentDir, getProject, type Project } from "./store.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_IMAGE = "ghcr.io/bry-guy/pi-web:latest";
const DEFAULT_MODEL_PROVIDER = "pi-web-anthropic";
const DEFAULT_MODEL = "claude-haiku-4-5";
const DEFAULT_BINARIES = ["/usr/local/bin/node", "/usr/bin/curl"];

const BASE_READ_ONLY = ["/usr", "/lib", "/proc", "/dev/urandom", "/app", "/etc", "/var/log", "/bin", "/sbin"];
const BASE_READ_WRITE = ["/sandbox", "/tmp", "/dev/null"];
const RESERVED_ENV = new Set([
	"PI_ROLE",
	"PI_CODING_AGENT_DIR",
	"PI_ANTHROPIC_PLACEHOLDER_FILE",
	"AGENT_SANDBOX",
	"AGENT_PROJECT",
	"AGENT_ROLE",
]);

export interface SandboxExecutionPlan {
	sandboxName: string;
	project: string;
	image: string;
	model: string;
	modelProvider: string;
	providers: string[];
	environment: Record<string, string>;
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

type AnyPerm = PermissionDef | ResolvedPermissionDef;

function ensureResolved(perms: AnyPerm[]): ResolvedPermissionDef[] {
	return perms.map((p) =>
		"mac" in p || "web" in p
			? resolvePermissionForTarget(p as PermissionDef, "mac")
			: {
					name: p.name,
					providers: p.providers,
					egress: p.egress,
					mounts: p.mounts,
					environment: p.environment ?? {},
					packages: p.packages ?? [],
					middlewares: p.middlewares ?? [],
				},
	);
}

/** Build OpenShell policy YAML from a role's granted permissions (resolved for Mac). */
export function buildSandboxPolicy(permissions: AnyPerm[]): string {
	const resolved = ensureResolved(permissions);
	const ro = [...BASE_READ_ONLY];
	const rw = [...BASE_READ_WRITE];
	for (const p of resolved) {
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

	const egressEntries: { name: string; rule: ResolvedPermissionDef["egress"][number] }[] = [];
	for (const p of resolved) {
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
export function buildWorkerContext(role: string, permissions: AnyPerm[]): string {
	const resolved = ensureResolved(permissions);
	const lines = [`You are running inside an isolated OpenShell VM sandbox as role "${role}".`];
	const mounts = resolved.flatMap((p) => p.mounts);
	if (mounts.length) {
		lines.push("Mounted directories:");
		for (const m of mounts) lines.push(`- ${m.target} (${m.access})`);
	}
	const egress = resolved.flatMap((p) => p.egress);
	if (egress.length) {
		lines.push("Allowed network endpoints:");
		for (const e of egress) {
			const scheme = e.port === 443 ? "https" : "http";
			lines.push(`- ${scheme}://${e.host}:${e.port} (${e.protocol}, ${e.access})`);
		}
	}
	const envKeys = [...new Set(resolved.flatMap((p) => Object.keys(p.environment)))].sort();
	if (envKeys.length) {
		lines.push(`Configured environment variables: ${envKeys.join(", ")}.`);
	}
	const providers = [...new Set(resolved.flatMap((p) => p.providers))];
	if (providers.length) {
		lines.push(
			`Attached gateway providers: ${providers.join(", ")}. Provider credentials are injected by the host proxy via placeholder env vars (never print env vars containing placeholders).`,
		);
	}
	return lines.join("\n");
}

/** Build VM driver bind-mount config JSON from a role's granted permissions. */
export function buildDriverConfig(permissions: AnyPerm[]): string | undefined {
	const resolved = ensureResolved(permissions);
	const mounts = resolved.flatMap((p) =>
		p.mounts.map((m) => ({
			source: m.source,
			target: m.target,
			read_only: m.access === "read-only",
		})),
	);
	if (!mounts.length) return undefined;
	return JSON.stringify({ vm: { mounts } });
}

/** Merge environment maps from resolved permissions, blocking reserved runtime vars. */
export function buildPermissionEnv(permissions: AnyPerm[]): Record<string, string> {
	const resolved = ensureResolved(permissions);
	const env: Record<string, string> = {};
	for (const p of resolved) {
		for (const [k, v] of Object.entries(p.environment)) {
			if (k.startsWith("OPENSHELL_") || RESERVED_ENV.has(k)) {
				throw new Error(`Permission "${p.name}": environment variable "${k}" is reserved`);
			}
			env[k] = v;
		}
	}
	return env;
}

/** Sync current Anthropic OAuth access token from `~/.pi/agent/auth.json` into OpenShell provider when changed (never logs token). */
export async function syncAnthropicProvider(modelProvider: string): Promise<void> {
	if (modelProvider !== DEFAULT_MODEL_PROVIDER || process.env.PI_OPENSHELL_SKIP_AUTH_SYNC === "1") return;
	const authPath = join(agentDir(), "auth.json");
	if (!existsSync(authPath)) return;
	let token = "";
	try {
		const raw = JSON.parse(readFileSync(authPath, "utf8"));
		token = typeof raw?.anthropic?.access === "string" ? raw.anthropic.access.trim() : "";
	} catch {
		return;
	}
	if (!token || token.includes("openshell")) return;

	const cacheDir = join(homedir(), ".cache");
	const hashFile = join(cacheDir, "openshell-anthropic-token.sha256");
	const digest = createHash("sha256").update(token).digest("hex");
	try {
		if (existsSync(hashFile) && readFileSync(hashFile, "utf8").trim() === digest) return;
	} catch {}

	try {
		// Pass token via env lookup (`--credential access_token`) so it never appears in argv/ps.
		await execFileAsync("openshell", ["provider", "update", modelProvider, "--credential", "access_token"], {
			timeout: 15_000,
			env: { ...process.env, access_token: token },
		});
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(hashFile, `${digest}\n`, { mode: 0o600 });
	} catch {
		// Best-effort: let sandbox run proceed (or surface its own auth error if expired).
	}
}

async function herdrJson(args: string[]): Promise<any> {
	const { stdout } = await execFileAsync("herdr", args, { timeout: 2500 });
	return JSON.parse(stdout || "{}")?.result;
}

interface HerdrRoleViewer {
	log(line: string): void;
	finish(ok: boolean, elapsedSec: number): Promise<void>;
}

/** Best-effort non-focus Herdr tab streaming a live sandboxed role run under its project workspace. */
async function openHerdrRoleViewer(plan: SandboxExecutionPlan, logFile: string, doneFile: string): Promise<HerdrRoleViewer> {
	const noop: HerdrRoleViewer = {
		log(line) {
			try {
				appendFileSync(logFile, line);
			} catch {}
		},
		async finish() {},
	};
	if (process.env.HERDR_ENV !== "1" || process.env.AGENT_HERDR_VIEW === "0") return noop;

	let paneId: string | undefined;
	const shortRole = plan.role.split("/").pop() ?? plan.role;
	try {
		const wsList = (await herdrJson(["workspace", "list"]))?.workspaces ?? [];
		const targetWs =
			wsList.find((w: any) => w.label === plan.project)?.workspace_id ?? process.env.HERDR_WORKSPACE_ID;
		if (!targetWs) return noop;

		const created = await herdrJson([
			"tab",
			"create",
			"--workspace",
			targetWs,
			"--no-focus",
			"--label",
			`🔒 ${shortRole}`,
		]);
		paneId = created?.root_pane?.pane_id;
		if (!paneId) return noop;

		await execFileAsync(
			"herdr",
			[
				"pane",
				"report-metadata",
				paneId,
				"--source",
				"custom:agent-trust",
				"--token",
				`trust=🔒 ${shortRole}`,
				"--token",
				"prefix=🔒",
				"--token",
				`session=${shortRole}`,
			],
			{ timeout: 2500 },
		).catch(() => {});

		await execFileAsync(
			"herdr",
			[
				"pane",
				"report-agent",
				paneId,
				"--source",
				"custom:agent-role",
				"--agent",
				"pi",
				"--state",
				"working",
			],
			{ timeout: 2500 },
		).catch(() => {});

		const viewerScript = `clear; printf '\\033[1;32m🔒 SANDBOXED ROLE: %s\\033[0m  (project: %s · sandbox: %s)\\n\\n' '${plan.role}' '${plan.project}' '${plan.sandboxName}'; tail -n +1 -f '${logFile}' & TPID=$!; while [ ! -f '${doneFile}' ]; do sleep 0.25; done; sleep 0.2; kill $TPID 2>/dev/null || true; printf '\\n\\033[2m--- %s ---\\033[0m\\n' "$(cat '${doneFile}')"`;
		await execFileAsync("herdr", ["pane", "run", paneId, viewerScript], { timeout: 2500 }).catch(() => {});
	} catch {
		return noop;
	}

	return {
		log(line) {
			try {
				appendFileSync(logFile, line);
			} catch {}
		},
		async finish(ok, elapsedSec) {
			try {
				writeFileSync(
					doneFile,
					`${ok ? "✓ Done" : "✗ Error"} in ${elapsedSec.toFixed(1)}s · sandbox ${plan.sandboxName} deleted`,
				);
			} catch {}
			if (paneId) {
				await execFileAsync(
					"herdr",
					[
						"pane",
						"report-agent",
						paneId,
						"--source",
						"custom:agent-role",
						"--agent",
						"pi",
						"--state",
						"idle",
					],
					{ timeout: 2500 },
				).catch(() => {});
			}
		},
	};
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
	await syncAnthropicProvider(plan.modelProvider);

	const startedAt = Date.now();
	const dir = mkdtempSync(join(tmpdir(), "pi-openshell-"));
	const policyFile = join(dir, "policy.yaml");
	const logFile = join(dir, "run.log");
	const doneFile = join(dir, "run.done");
	writeFileSync(policyFile, plan.policyYaml, { mode: 0o600 });
	writeFileSync(logFile, "", { mode: 0o600 });

	const viewer = await openHerdrRoleViewer(plan, logFile, doneFile);

	const createArgs = ["sandbox", "create", "--name", plan.sandboxName, "--from", plan.image];
	for (const prov of plan.providers) createArgs.push("--provider", prov);
	if (plan.driverConfigJson) createArgs.push("--driver-config-json", plan.driverConfigJson);
	createArgs.push("--policy", policyFile, "--", "/bin/sh", "-c", "sleep 3600");

	onUpdate?.(`Starting OpenShell sandbox ${plan.sandboxName}…`);
	viewer.log(`Starting OpenShell sandbox ${plan.sandboxName} (providers: ${plan.providers.join(", ")})…\n`);
	const createProc = spawn("openshell", createArgs, { stdio: ["ignore", "pipe", "pipe"] });
	let createErr = "";
	createProc.stderr.on("data", (d) => {
		createErr += String(d);
	});
	const createExited = new Promise<number | null>((resolve) => createProc.on("exit", resolve));

	let ok = false;
	try {
		await Promise.race([
			waitForSandboxReady(plan.sandboxName, signal),
			createExited.then((code) => {
				if (code !== 0) throw new Error(`openshell sandbox create failed (rc=${code}): ${createErr.trim()}`);
			}),
		]);

		onUpdate?.(`Running ${plan.role} in ${plan.sandboxName}…`);
		viewer.log(`Sandbox Ready. Running ${plan.role}…\n\n`);
		const promptB64 = Buffer.from(plan.msg, "utf8").toString("base64");
		const roleB64 = Buffer.from(plan.role, "utf8").toString("base64");
		const projB64 = Buffer.from(plan.project, "utf8").toString("base64");
		const envExports = Object.entries(plan.environment).map(([k, v]) => {
			const vB64 = Buffer.from(v, "utf8").toString("base64");
			return `export ${k}="$(printf '%s' '${vB64}' | base64 -d)"`;
		});

		const script = [
			"set -eu",
			"mkdir -p /tmp/pi-agent",
			'cat > /tmp/pi-agent/auth.json <<\'EOF\'\n{"anthropic":{"type":"oauth","access":"sk-ant-oat01-openshell","refresh":"unused","expires":4102444800000}}\nEOF',
			`printf '%s' '${promptB64}' | base64 -d > /tmp/pi-agent/prompt.txt`,
			`export PI_ROLE="$(printf '%s' '${roleB64}' | base64 -d)"`,
			`export AGENT_ROLE="$PI_ROLE"`,
			`export AGENT_PROJECT="$(printf '%s' '${projB64}' | base64 -d)"`,
			"export AGENT_SANDBOX=openshell",
			"export PI_CODING_AGENT_DIR=/tmp/pi-agent",
			"export PI_ANTHROPIC_PLACEHOLDER_FILE=/tmp/pi-agent/placeholder",
			...envExports,
			`exec /app/node_modules/.bin/pi --no-session -e /app/server/extensions/openshell-oauth.js --provider anthropic --model '${plan.model}' -p "$(cat /tmp/pi-agent/prompt.txt)" </dev/null`,
		].join("\n");

		const res = await new Promise<{ code: number | null; stdout: string; stderr: string; error?: Error }>((resolve) => {
			const child = spawn(
				"openshell",
				["sandbox", "exec", "-n", plan.sandboxName, "--no-login-shell", "--", "/bin/sh", "-c", script],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let stdout = "";
			let stderr = "";
			const timer = setTimeout(() => {
				try {
					child.kill("SIGTERM");
				} catch {}
				resolve({ code: null, stdout, stderr, error: new Error("OpenShell role run timed out after 15m") });
			}, 15 * 60_000);
			const onAbort = () => {
				try {
					child.kill("SIGTERM");
				} catch {}
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			child.stdout.on("data", (d) => {
				const s = String(d);
				stdout += s;
				viewer.log(s);
			});
			child.stderr.on("data", (d) => {
				const s = String(d);
				stderr += s;
				viewer.log(s);
			});
			child.on("error", (err) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve({ code: null, stdout, stderr, error: err });
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve({ code, stdout, stderr });
			});
		});

		if (res.error || res.code !== 0) {
			const out = [res.stdout, res.stderr, res.error?.message].filter(Boolean).join("\n").trim();
			return { status: "error", text: out || "OpenShell role run failed", isError: true };
		}
		ok = true;
		const text = res.stdout.trim() || res.stderr.trim() || "(no output)";
		return { status: "done", text, isError: false };
	} finally {
		try {
			createProc.kill("SIGTERM");
		} catch {}
		try {
			await execFileAsync("openshell", ["sandbox", "delete", plan.sandboxName], { timeout: 30_000 });
		} catch {}
		await viewer.finish(ok, (Date.now() - startedAt) / 1000);
		// Keep log dir briefly if Herdr viewer is tailing doneFile, then remove.
		if (process.env.HERDR_ENV === "1" && process.env.AGENT_HERDR_VIEW !== "0") {
			setTimeout(() => {
				try {
					rmSync(dir, { recursive: true, force: true });
				} catch {}
			}, 2000).unref?.();
		} else {
			rmSync(dir, { recursive: true, force: true });
		}
	}
};

export interface OpenShellRunnerOptions {
	executor?: SandboxExecutor;
	grantsFile?: string;
	permsDir?: string;
	agentsDir?: string;
	local?: boolean;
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
			if (hasV2GrantEntry(project.id, role, opts.grantsFile, project.name, { agentsDir: opts.agentsDir, local: opts.local })) {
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
			if (o.background) throw new Error("OpenShell runner does not support background runs yet.");
			if (o.followUp) throw new Error("OpenShell runner does not support follow-up runs yet.");

			const project = lookupProject(o.project);
			if (!project) throw new Error(`Unknown project "${o.project}"`);

			// Re-verify grant membership, permission existence, and pinned SHA-256 digests.
			const resolvedGrant = verifyRoleGrantV2(project.id, project.name, o.role, {
				grantsFile: opts.grantsFile,
				permsDir: opts.permsDir,
				agentsDir: opts.agentsDir,
				local: opts.local,
			});

			// Resolve target-aware permissions strictly for Mac (fails closed on web-only permissions).
			const macPerms = resolvedGrant.permissions.map((p) => resolvePermissionForTarget(p, "mac"));
			const environment = buildPermissionEnv(macPerms);

			const modelProvider = opts.modelProvider ?? process.env.PI_OPENSHELL_MODEL_PROVIDER ?? DEFAULT_MODEL_PROVIDER;
			const providers = [...new Set([modelProvider, ...macPerms.flatMap((p) => p.providers)])];
			const plan: SandboxExecutionPlan = {
				sandboxName: `role-${randomBytes(4).toString("hex")}`,
				project: project.name,
				image: opts.image ?? process.env.PI_OPENSHELL_IMAGE ?? DEFAULT_IMAGE,
				model: opts.model ?? process.env.PI_OPENSHELL_MODEL ?? DEFAULT_MODEL,
				modelProvider,
				providers,
				environment,
				policyYaml: buildSandboxPolicy(macPerms),
				driverConfigJson: buildDriverConfig(macPerms),
				role: o.role,
				msg: `${buildWorkerContext(o.role, macPerms)}\n\nTask:\n${o.msg}`,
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
