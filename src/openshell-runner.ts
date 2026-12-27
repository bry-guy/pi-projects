import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	canonicalJson,
	hasV2GrantEntry,
	type PermissionDef,
	verifyRoleGrantV2,
} from "./grants-v2.ts";
import type { HostRunner, WaitResult } from "./role-runs.ts";
import { loadRole } from "./roles.ts";
import { agentDir, getProject, type Project } from "./store.ts";
import { createWorkspacedRunner, shouldUseRemoteRunner } from "./workspaced-runner.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_IMAGE = "ghcr.io/bry-guy/pi-web:latest";
const DEFAULT_MODEL_PROVIDER = "pi-web-anthropic";
const GOOGLE_AI_ULTRA_MODEL_PROVIDER = "pi-web-google-ai-ultra";
const DEFAULT_MODEL = "claude-haiku-4-5";
const DEFAULT_BINARIES = ["/usr/local/bin/node", "/usr/bin/curl"];
const MAX_SANDBOX_NAME = 19;

const BASE_READ_ONLY = ["/usr", "/lib", "/proc", "/dev/urandom", "/app", "/etc", "/var/log", "/bin", "/sbin"];
const BASE_READ_WRITE = ["/sandbox", "/tmp", "/dev/null"];
const RESERVED_ENV = new Set([
	"HOME",
	"PI_ROLE",
	"PI_CODING_AGENT_DIR",
	"PI_ANTHROPIC_PLACEHOLDER_FILE",
	"PI_MODEL_PLACEHOLDERS_FILE",
	"AGENT_SANDBOX",
	"AGENT_PROJECT",
	"AGENT_ROLE",
]);

export const DEFAULT_MAC_SERVICE_URLS: Record<string, Record<string, string>> = {
	"castaway-api": {
		CASTAWAY_API_URL: "http://host.openshell.internal:8080",
	},
};

export interface SandboxExecutionPlan {
	sandboxName: string;
	specHash: string;
	project: string;
	image: string;
	provider: string;
	model: string;
	modelProvider: string;
	providers: string[];
	packages: string[];
	environment: Record<string, string>;
	policyYaml: string;
	role: string;
	msg: string;
	cwd: string;
	ephemeral?: boolean;
	fresh?: boolean;
}

export type SandboxExecutor = (
	plan: SandboxExecutionPlan,
	opts: { signal?: AbortSignal; onUpdate?: (text: string) => void },
) => Promise<WaitResult>;

export function roleSandboxName(project: string, roleId: string): string {
	const hash = createHash("sha256").update(`${project}:${roleId}`).digest("hex").slice(0, 6);
	const rawSlug = (roleId.split("/").pop() ?? roleId)
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const maxSlug = MAX_SANDBOX_NAME - 3 - 1 - hash.length;
	const slug = rawSlug.slice(0, maxSlug).replace(/-+$/, "");
	return slug ? `rl-${slug}-${hash}` : `rl-${hash}`;
}

export function sandboxSpecHash(spec: { image: string; providers: string[]; policyYaml: string }): string {
	return createHash("sha256")
		.update(canonicalJson({ image: spec.image, providers: [...spec.providers].sort(), policyYaml: spec.policyYaml }))
		.digest("hex")
		.slice(0, 16);
}

export function loadRunnerServiceUrls(filePath?: string): Record<string, Record<string, string>> {
	const merged: Record<string, Record<string, string>> = {};
	for (const [provider, vars] of Object.entries(DEFAULT_MAC_SERVICE_URLS)) {
		merged[provider] = { ...vars };
	}
	const target = filePath ?? process.env.OPENSHELL_SERVICE_URLS_FILE ?? join(homedir(), ".config", "openshell", "service-urls.json");
	if (!existsSync(target)) return merged;
	const raw = JSON.parse(readFileSync(target, "utf8")) as unknown;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`Invalid runner service URLs file ${target}: expected JSON object`);
	}
	for (const [provider, vars] of Object.entries(raw as Record<string, unknown>)) {
		if (!vars || typeof vars !== "object" || Array.isArray(vars)) continue;
		const clean: Record<string, string> = {};
		for (const [k, v] of Object.entries(vars as Record<string, unknown>)) {
			if (typeof v === "string") clean[k] = v;
		}
		merged[provider] = { ...(merged[provider] ?? {}), ...clean };
	}
	return merged;
}

export function buildSandboxPolicy(permissions: PermissionDef[]): string {
	const lines: string[] = [
		"version: 1",
		"filesystem_policy:",
		"  include_workdir: true",
		"  read_only:",
		...BASE_READ_ONLY.map((p) => `    - ${p}`),
		"  read_write:",
		...BASE_READ_WRITE.map((p) => `    - ${p}`),
	];

	const egressEntries: { name: string; rule: PermissionDef["egress"][number] }[] = [];
	for (const p of permissions) {
		p.egress.forEach((rule, i) => {
			const safe = p.name.replace(/[^a-z0-9_-]/gi, "_");
			egressEntries.push({ name: egressEntries.length === 0 && i === 0 ? safe : `${safe}_${i}`, rule });
		});
	}

	const hasPackages = permissions.some((p) => (p.packages?.length ?? 0) > 0);
	if (hasPackages) {
		egressEntries.push({
			name: "npm",
			rule: {
				host: "registry.npmjs.org",
				port: 443,
				protocol: "rest",
				access: "read-write",
				allowEncodedSlash: true,
				binaries: ["/usr/local/bin/node"],
			},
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
				lines.push("        enforcement: enforce");
				if (rule.rules?.length) {
					lines.push("        rules:");
					for (const r of rule.rules) {
						lines.push("          - allow:");
						lines.push(`              method: ${r.method}`);
						lines.push(`              path: ${JSON.stringify(r.path)}`);
					}
				} else {
					lines.push(`        access: ${rule.access ?? "read-only"}`);
				}
				if (rule.allowEncodedSlash) {
					lines.push("        allow_encoded_slash: true");
				}
			}
			lines.push("    binaries:");
			for (const b of bins) lines.push(`      - path: ${b}`);
		}
	}

	const middlewares = permissions.flatMap((p) => p.middlewares ?? []);
	if (middlewares.length) {
		lines.push("network_middlewares:");
		middlewares.forEach((m, i) => {
			lines.push(`  middleware-${i + 1}:`);
			lines.push(`    middleware: ${m.middleware}`);
			lines.push(`    order: ${i}`);
			lines.push("    endpoints:");
			lines.push("      include:");
			for (const host of m.hosts) lines.push(`        - ${host}`);
			if (m.config && Object.keys(m.config).length) {
				lines.push("    config:");
				for (const [k, v] of Object.entries(m.config).sort(([a], [b]) => a.localeCompare(b))) {
					lines.push(`      ${k}: ${JSON.stringify(v)}`);
				}
			}
		});
	}

	return `${lines.join("\n")}\n`;
}

export function buildWorkerContext(
	role: string,
	permissions: PermissionDef[],
	environment: Record<string, string> = {},
): string {
	const lines = [
		`You are running inside a persistent isolated OpenShell VM sandbox as role "${role}".`,
		"Workspace directory: /sandbox (persists across runs; clone repos here).",
	];
	const egress = permissions.flatMap((p) => p.egress);
	if (egress.length) {
		lines.push("Allowed network endpoints:");
		for (const e of egress) {
			const scheme = e.port === 443 ? "https" : "http";
			const mode = e.rules?.length ? `${e.rules.length} HTTP rule(s)` : e.access ?? "read-only";
			lines.push(`- ${scheme}://${e.host}:${e.port} (${e.protocol}, ${mode})`);
		}
	}
	const envKeys = [...new Set([...permissions.flatMap((p) => Object.keys(p.environment ?? {})), ...Object.keys(environment)])].sort();
	if (envKeys.length) {
		lines.push(`Configured environment variables: ${envKeys.join(", ")}.`);
	}
	const providers = [...new Set(permissions.flatMap((p) => p.providers))];
	if (providers.length) {
		lines.push(
			`Attached gateway providers: ${providers.join(", ")}. Provider credentials are injected by the host proxy via placeholder env vars (never print env vars containing placeholders).`,
		);
	}
	return lines.join("\n");
}

export function buildPermissionEnv(
	permissions: PermissionDef[],
	serviceUrls?: Record<string, Record<string, string>>,
): Record<string, string> {
	const urlMap = serviceUrls ?? loadRunnerServiceUrls();
	const env: Record<string, string> = {};
	const providers = [...new Set(permissions.flatMap((p) => p.providers))].sort();
	for (const prov of providers) {
		const vars = urlMap[prov];
		if (!vars) continue;
		for (const [k, v] of Object.entries(vars)) {
			if (k.startsWith("OPENSHELL_") || RESERVED_ENV.has(k)) {
				throw new Error(`Runner service URL for "${prov}": environment variable "${k}" is reserved`);
			}
			env[k] = v;
		}
	}
	for (const p of permissions) {
		for (const [k, v] of Object.entries(p.environment ?? {})) {
			if (k.startsWith("OPENSHELL_") || RESERVED_ENV.has(k)) {
				throw new Error(`Permission "${p.name}": environment variable "${k}" is reserved`);
			}
			env[k] = v;
		}
	}
	return env;
}

async function syncGatewayModelToken(
	authKey: "anthropic" | "google-ai-ultra",
	providerName: string,
	credentialKey: string,
	cacheName: string,
): Promise<void> {
	if (process.env.PI_OPENSHELL_SKIP_AUTH_SYNC === "1") return;
	const authPath = join(agentDir(), "auth.json");
	if (!existsSync(authPath)) return;
	let token = "";
	try {
		const raw = JSON.parse(readFileSync(authPath, "utf8"));
		token = typeof raw?.[authKey]?.access === "string" ? raw[authKey].access.trim() : "";
	} catch {
		return;
	}
	if (!token || token.includes("openshell")) return;

	const cacheDir = join(homedir(), ".cache");
	const hashFile = join(cacheDir, cacheName);
	const digest = createHash("sha256").update(token).digest("hex");
	try {
		if (existsSync(hashFile) && readFileSync(hashFile, "utf8").trim() === digest) return;
	} catch {}

	try {
		await execFileAsync("openshell", ["provider", "update", providerName, "--credential", credentialKey], {
			timeout: 15_000,
			env: { ...process.env, [credentialKey]: token },
		});
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(hashFile, `${digest}\n`, { mode: 0o600 });
	} catch {}
}

export async function syncModelProviders(providers: string[]): Promise<void> {
	const set = new Set(providers);
	if (set.has(DEFAULT_MODEL_PROVIDER)) {
		await syncGatewayModelToken("anthropic", DEFAULT_MODEL_PROVIDER, "access_token", "openshell-anthropic-token.sha256");
	}
	if (set.has(GOOGLE_AI_ULTRA_MODEL_PROVIDER)) {
		await syncGatewayModelToken(
			"google-ai-ultra",
			GOOGLE_AI_ULTRA_MODEL_PROVIDER,
			"OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER",
			"openshell-google-ai-ultra-token.sha256",
		);
	}
}

function runnerStateDir(): string {
	return process.env.OPENSHELL_RUNNER_STATE_DIR || join(homedir(), ".local", "state", "openshell-runner");
}

function sandboxStateFile(sandboxName: string): string {
	return join(runnerStateDir(), "sandboxes", `${sandboxName}.json`);
}

function sandboxLockFile(sandboxName: string): string {
	return join(runnerStateDir(), "locks", `${sandboxName}.lock`);
}

function readSandboxState(sandboxName: string): { specHash?: string } | undefined {
	const file = sandboxStateFile(sandboxName);
	if (!existsSync(file)) return undefined;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as { specHash?: string };
	} catch {
		return undefined;
	}
}

function writeSandboxState(sandboxName: string, data: Record<string, unknown>): void {
	const file = sandboxStateFile(sandboxName);
	mkdirSync(join(runnerStateDir(), "sandboxes"), { recursive: true });
	writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function removeSandboxState(sandboxName: string): void {
	try {
		rmSync(sandboxStateFile(sandboxName), { force: true });
	} catch {}
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function acquireSandboxLock(sandboxName: string): () => void {
	const dir = join(runnerStateDir(), "locks");
	mkdirSync(dir, { recursive: true });
	const lock = sandboxLockFile(sandboxName);
	if (existsSync(lock)) {
		try {
			const existing = JSON.parse(readFileSync(lock, "utf8")) as { pid?: number };
			if (existing?.pid && existing.pid !== process.pid && isPidAlive(existing.pid)) {
				throw new Error(
					`OpenShell sandbox ${sandboxName} is currently in use by pid ${existing.pid} (pass --ephemeral to run a separate throwaway sandbox).`,
				);
			}
		} catch (e) {
			if (e instanceof Error && e.message.includes("currently in use")) throw e;
		}
	}
	writeFileSync(lock, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
	return () => {
		try {
			if (existsSync(lock)) {
				const cur = JSON.parse(readFileSync(lock, "utf8")) as { pid?: number };
				if (cur?.pid === process.pid) rmSync(lock, { force: true });
			}
		} catch {}
	};
}

export interface SandboxListItem {
	name: string;
	phase: string;
}

export async function listLocalSandboxes(): Promise<SandboxListItem[]> {
	const { stdout } = await execFileAsync("openshell", ["sandbox", "list", "-o", "json"], { timeout: 10_000 });
	const parsed = JSON.parse(stdout || "{}") as { sandboxes?: Array<{ name?: string; phase?: string }> };
	return (parsed.sandboxes ?? [])
		.filter((s) => typeof s?.name === "string")
		.map((s) => ({ name: s.name!, phase: String(s.phase ?? "") }));
}

export async function waitForSandboxReady(name: string, signal?: AbortSignal, timeoutMs = 90_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) throw new Error("Aborted while waiting for OpenShell sandbox");
		try {
			const list = await listLocalSandboxes();
			const entry = list.find((s) => s.name === name);
			if (entry?.phase === "Ready") return;
			if (entry?.phase === "Error") throw new Error(`OpenShell sandbox ${name} entered Error phase`);
		} catch (e) {
			if (e instanceof Error && e.message.includes("Error phase")) throw e;
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`Timed out waiting for OpenShell sandbox ${name} to become Ready`);
}

export interface EnsureSandboxOpts {
	sandboxName: string;
	project: string;
	role: string;
	image: string;
	providers: string[];
	policyYaml: string;
	specHash: string;
	fresh?: boolean;
	ephemeral?: boolean;
	signal?: AbortSignal;
	onStatus?: (msg: string) => void;
}

export async function ensurePersistentSandbox(opts: EnsureSandboxOpts): Promise<{ action: "created" | "started" | "reused" }> {
	const list = await listLocalSandboxes();
	const existing = list.find((s) => s.name === opts.sandboxName);
	const saved = readSandboxState(opts.sandboxName);
	const specChanged = !saved || saved.specHash !== opts.specHash;

	if (existing && (opts.fresh || opts.ephemeral || existing.phase === "Error" || specChanged)) {
		opts.onStatus?.(`Recreating OpenShell sandbox ${opts.sandboxName} (${opts.fresh ? "fresh" : existing.phase === "Error" ? "error" : "spec changed"})…`);
		await execFileAsync("openshell", ["sandbox", "delete", opts.sandboxName], { timeout: 30_000 }).catch(() => {});
		removeSandboxState(opts.sandboxName);
	} else if (existing) {
		if (existing.phase === "Ready") {
			opts.onStatus?.(`Reusing running OpenShell sandbox ${opts.sandboxName}…`);
			return { action: "reused" };
		}
		if (existing.phase === "Suspended" || existing.phase === "Suspending") {
			opts.onStatus?.(`Resuming OpenShell sandbox ${opts.sandboxName}…`);
			await execFileAsync("openshell", ["sandbox", "resume", opts.sandboxName], { timeout: 60_000 });
			await waitForSandboxReady(opts.sandboxName, opts.signal);
			return { action: "started" };
		}
		opts.onStatus?.(`Starting persistent OpenShell sandbox ${opts.sandboxName}…`);
		await execFileAsync("openshell", ["sandbox", "start", opts.sandboxName], { timeout: 60_000 });
		await waitForSandboxReady(opts.sandboxName, opts.signal);
		return { action: "started" };
	}

	const dir = mkdtempSync(join(tmpdir(), "pi-openshell-pol-"));
	const policyFile = join(dir, "policy.yaml");
	writeFileSync(policyFile, opts.policyYaml, { mode: 0o600 });
	try {
		const createArgs = [
			"sandbox",
			"create",
			"--name",
			opts.sandboxName,
			"--from",
			opts.image,
			"--policy",
			policyFile,
			"--detach",
			"--no-tty",
			"--no-auto-providers",
			"--restart-policy",
			"never",
		];
		for (const prov of opts.providers) createArgs.push("--provider", prov);
		createArgs.push("--", "/bin/sh", "-c", "sleep 86400");

		opts.onStatus?.(`Creating OpenShell sandbox ${opts.sandboxName}…`);
		await execFileAsync("openshell", createArgs, { timeout: 120_000 });
		await waitForSandboxReady(opts.sandboxName, opts.signal);
		if (!opts.ephemeral) {
			writeSandboxState(opts.sandboxName, {
				sandboxName: opts.sandboxName,
				project: opts.project,
				role: opts.role,
				specHash: opts.specHash,
				image: opts.image,
				providers: opts.providers,
				updatedAt: new Date().toISOString(),
			});
		}
		return { action: "created" };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function stopPersistentSandbox(sandboxName: string): Promise<void> {
	await execFileAsync("openshell", ["sandbox", "stop", sandboxName], { timeout: 30_000 });
}

export async function resetPersistentSandbox(project: string, roleId: string): Promise<string> {
	const name = roleSandboxName(project, roleId);
	await execFileAsync("openshell", ["sandbox", "delete", name], { timeout: 30_000 }).catch(() => {});
	removeSandboxState(name);
	return name;
}

async function herdrJson(args: string[]): Promise<any> {
	const { stdout } = await execFileAsync("herdr", args, { timeout: 2500 });
	return JSON.parse(stdout || "{}")?.result;
}

interface HerdrRoleViewer {
	log(line: string): void;
	finish(ok: boolean, elapsedSec: number, disposition: string): Promise<void>;
}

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
				"trust=role",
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

		const viewerScript = `clear; printf '\\033[1;32m🔒 sandboxed role: %s\\033[0m  (project: %s · sandbox: %s)\\n\\n' '${plan.role}' '${plan.project}' '${plan.sandboxName}'; tail -n +1 -f '${logFile}' & TPID=$!; while [ ! -f '${doneFile}' ]; do sleep 0.25; done; sleep 0.2; kill $TPID 2>/dev/null || true; printf '\\n\\033[2m--- %s ---\\033[0m\\n' "$(cat '${doneFile}')"`;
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
		async finish(ok, elapsedSec, disposition) {
			try {
				writeFileSync(
					doneFile,
					`${ok ? "✓ Done" : "✗ Error"} in ${elapsedSec.toFixed(1)}s · sandbox ${plan.sandboxName} ${disposition}`,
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

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildRunScript(
	plan: Pick<SandboxExecutionPlan, "msg" | "role" | "project" | "environment" | "providers" | "packages" | "provider" | "model">,
): string {
	const promptB64 = Buffer.from(plan.msg, "utf8").toString("base64");
	const roleB64 = Buffer.from(plan.role, "utf8").toString("base64");
	const projB64 = Buffer.from(plan.project, "utf8").toString("base64");
	const envExports = Object.entries(plan.environment).map(([k, v]) => {
		const vB64 = Buffer.from(v, "utf8").toString("base64");
		return `export ${k}="$(printf '%s' '${vB64}' | base64 -d)"`;
	});

	const markerAuth: Record<string, { type: "oauth"; access: string; refresh: string; expires: number }> = {};
	if (plan.providers.includes(DEFAULT_MODEL_PROVIDER)) {
		markerAuth.anthropic = { type: "oauth", access: "sk-ant-oat01-openshell", refresh: "unused", expires: 4102444800000 };
	}
	if (plan.providers.includes(GOOGLE_AI_ULTRA_MODEL_PROVIDER)) {
		markerAuth["google-ai-ultra"] = {
			type: "oauth",
			access: "ya29.openshell-google-ai-ultra",
			refresh: "unused",
			expires: 4102444800000,
		};
	}
	const authJsonB64 = Buffer.from(`${JSON.stringify(markerAuth)}\n`, "utf8").toString("base64");
	const extensionArgs = plan.packages.map((p) => ` -e ${shellQuote(p)}`).join("");

	return [
		"set -eu",
		"mkdir -p /tmp/pi-agent /sandbox",
		`printf '%s' '${authJsonB64}' | base64 -d > /tmp/pi-agent/auth.json`,
		`printf '%s' '${promptB64}' | base64 -d > /tmp/pi-agent/prompt.txt`,
		"export HOME=/sandbox",
		`export PI_ROLE="$(printf '%s' '${roleB64}' | base64 -d)"`,
		`export AGENT_ROLE="$PI_ROLE"`,
		`export AGENT_PROJECT="$(printf '%s' '${projB64}' | base64 -d)"`,
		"export AGENT_SANDBOX=openshell",
		"export PI_CODING_AGENT_DIR=/tmp/pi-agent",
		"export PI_ANTHROPIC_PLACEHOLDER_FILE=/tmp/pi-agent/placeholder",
		"export PI_MODEL_PLACEHOLDERS_FILE=/tmp/pi-agent/placeholders.json",
		...envExports,
		"cd /sandbox",
		`exec /app/node_modules/.bin/pi --no-session -e /app/server/extensions/openshell-oauth.js${extensionArgs} --provider ${shellQuote(plan.provider)} --model ${shellQuote(plan.model)} -p "$(cat /tmp/pi-agent/prompt.txt)" </dev/null`,
	].join("\n");
}

export const defaultSandboxExecutor: SandboxExecutor = async (plan, { signal, onUpdate }) => {
	await syncModelProviders(plan.providers);

	const startedAt = Date.now();
	const dir = mkdtempSync(join(tmpdir(), "pi-openshell-"));
	const logFile = join(dir, "run.log");
	const doneFile = join(dir, "run.done");
	writeFileSync(logFile, "", { mode: 0o600 });

	const releaseLock = plan.ephemeral ? () => {} : acquireSandboxLock(plan.sandboxName);
	const viewer = await openHerdrRoleViewer(plan, logFile, doneFile);

	let ok = false;
	try {
		const ensured = await ensurePersistentSandbox({
			sandboxName: plan.sandboxName,
			project: plan.project,
			role: plan.role,
			image: plan.image,
			providers: plan.providers,
			policyYaml: plan.policyYaml,
			specHash: plan.specHash,
			fresh: plan.fresh,
			ephemeral: plan.ephemeral,
			signal,
			onStatus(msg) {
				onUpdate?.(msg);
				viewer.log(`${msg}\n`);
			},
		});

		onUpdate?.(`Running ${plan.role} in ${plan.sandboxName} (${ensured.action})…`);
		viewer.log(`Sandbox Ready (${ensured.action}). Running ${plan.role}…\n\n`);
		const script = buildRunScript(plan);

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
		if (plan.ephemeral) {
			await execFileAsync("openshell", ["sandbox", "delete", plan.sandboxName], { timeout: 30_000 }).catch(() => {});
		} else {
			await stopPersistentSandbox(plan.sandboxName).catch(() => {});
		}
		releaseLock();
		await viewer.finish(ok, (Date.now() - startedAt) / 1000, plan.ephemeral ? "deleted" : "stopped (workspace preserved)");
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
	agentsDir?: string;
	local?: boolean;
	image?: string;
	modelProvider?: string;
	model?: string;
	serviceUrls?: Record<string, Record<string, string>>;
	ephemeral?: boolean;
	lookupProject?: (name: string) => Project | undefined;
}

export function createOpenShellRunner(opts: OpenShellRunnerOptions = {}): HostRunner {
	const executor = opts.executor ?? defaultSandboxExecutor;
	const lookupProject = opts.lookupProject ?? getProject;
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
			if (o.background) throw new Error("OpenShell runner does not support background runs yet.");
			if (o.followUp) throw new Error("OpenShell runner does not support follow-up runs yet.");

			const project = lookupProject(o.project);
			if (!project) throw new Error(`Unknown project "${o.project}"`);

			const resolvedGrant = verifyRoleGrantV2(project.id, project.name, o.role, {
				agentsDir: opts.agentsDir,
				local: opts.local,
			});

			const environment = buildPermissionEnv(resolvedGrant.permissions, opts.serviceUrls);
			const packages = [...new Set(resolvedGrant.permissions.flatMap((p) => p.packages ?? []))].sort();
			const rawModel = opts.model ?? process.env.PI_OPENSHELL_MODEL ?? DEFAULT_MODEL;
			const slashIdx = rawModel.indexOf("/");
			const piProvider = slashIdx > 0 ? rawModel.slice(0, slashIdx) : "anthropic";
			const modelId = slashIdx > 0 ? rawModel.slice(slashIdx + 1) : rawModel;
			const inferredModelProvider =
				piProvider === "google-ai-ultra"
					? GOOGLE_AI_ULTRA_MODEL_PROVIDER
					: piProvider === "antigravity"
						? ""
						: DEFAULT_MODEL_PROVIDER;
			const modelProvider = opts.modelProvider ?? process.env.PI_OPENSHELL_MODEL_PROVIDER ?? inferredModelProvider;
			const permProviders = resolvedGrant.permissions.flatMap((p) => p.providers);
			const providers = [...new Set([...(modelProvider ? [modelProvider] : []), ...permProviders])];
			const image = opts.image ?? process.env.PI_OPENSHELL_IMAGE ?? DEFAULT_IMAGE;
			const policyYaml = buildSandboxPolicy(resolvedGrant.permissions);
			const specHash = sandboxSpecHash({ image, providers, policyYaml });
			const sandboxName = opts.ephemeral
				? `rl-e-${randomBytes(4).toString("hex")}`
				: roleSandboxName(project.name, o.role);

			const plan: SandboxExecutionPlan = {
				sandboxName,
				specHash,
				project: project.name,
				image,
				provider: piProvider,
				model: modelId,
				modelProvider,
				providers,
				packages,
				environment,
				policyYaml,
				role: o.role,
				msg: `${buildWorkerContext(o.role, resolvedGrant.permissions, environment)}\n\nTask:\n${o.msg}`,
				cwd: o.cwd,
				ephemeral: opts.ephemeral,
			};

			return serialize(() => executor(plan, { signal: o.signal, onUpdate: o.onUpdate }));
		},
	};
}

export default function (_pi: ExtensionAPI) {
	const KEY = Symbol.for("pi-role-runner.v1");
	if (!(globalThis as any)[KEY]) {
		(globalThis as any)[KEY] = shouldUseRemoteRunner() ? createWorkspacedRunner() : createOpenShellRunner();
	}
}
