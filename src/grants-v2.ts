// Harness-agnostic grants v2 and admin-defined permissions catalog.
//
// Supports two sources (checked in order):
// 1. Unified GitOps catalog (`infra/agents/` via AGENT_GRANTS_DIR or auto-detected infra repo):
//    - Permissions live in `<dir>/permissions/*.yaml` with shared fields and/or `mac:` / `web:` target blocks.
//    - Grants live in `<dir>/grants.json` keyed by project name (`projects.<name>.roles.<repo>/<role>`).
//    - When backed by a git checkout, reads from `origin/main` by default (works offline; prevents dirty local edits
//      from silently widening grants) unless `AGENT_GRANTS_LOCAL=1` is set.
// 2. Legacy/local SSH-signed grants (`~/.pi/agent/pi-grants.json` + `~/.config/pi-permissions/*.yaml`):
//    - Signed with `ssh-keygen -Y` under namespace `pi-grants-v2` using the same trust anchor as `pi-roles.json`.
//    - Used when `PI_GRANTS_V2_FILE` / `PI_PERMISSIONS_DIR` are explicitly set, or as fallback/local override when
//      `infra/agents/` is absent or does not grant a role.
//
// In both modes, every granted permission is pinned as `<name>@<sha256>` of its canonical normalized definition
// (identical algorithm to `infra/agents/verify.mjs` and `pi-web/workspaced/agent-grants.js`).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { allowedSignersFile, validateRoleId } from "./roles.ts";
import { agentDir } from "./store.ts";

export const GRANTS_V2_NAMESPACE = "pi-grants-v2";
const PRINCIPAL = "pi-roles";
const PERM_NAME = /^[a-z0-9][a-z0-9._:-]*$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export type GrantTarget = "mac" | "web";

export interface EgressRule {
	host: string;
	port: number;
	protocol: "rest" | "tcp";
	access: "read-only" | "read-write" | "full";
	binaries?: string[];
	allowEncodedSlash?: boolean;
}

export interface MountRule {
	source: string;
	target: string;
	access: "read-only" | "read-write";
}

export interface MiddlewareRule {
	middleware: string;
	hosts: string[];
	config?: Record<string, unknown>;
}

export interface PermissionTargetBlock {
	providers?: string[];
	egress?: EgressRule[];
	mounts?: MountRule[];
	environment?: Record<string, string>;
	packages?: string[];
	middlewares?: MiddlewareRule[];
	noop?: boolean;
}

export interface PermissionDef {
	name: string;
	providers: string[];
	egress: EgressRule[];
	mounts: MountRule[];
	environment?: Record<string, string>;
	packages?: string[];
	middlewares?: MiddlewareRule[];
	mac?: PermissionTargetBlock;
	web?: PermissionTargetBlock;
}

export interface ResolvedPermissionDef {
	name: string;
	providers: string[];
	egress: EgressRule[];
	mounts: MountRule[];
	environment: Record<string, string>;
	packages: string[];
	middlewares: MiddlewareRule[];
}

export interface RoleGrantSpec {
	permissions: string[];
	web?: Record<string, unknown>;
	description?: string;
}

export type RoleGrantEntry = string[] | RoleGrantSpec;

export interface ProjectGrantV2 {
	name?: string;
	/** roleId ("<repo>/<role>") -> pinned permission list or rich role grant spec */
	roles: Record<string, RoleGrantEntry>;
}

export interface GrantsV2File {
	version: 2;
	projects: Record<string, ProjectGrantV2>;
	signature?: string;
}

export interface ResolvedRoleGrantV2 {
	roleId: string;
	permissions: PermissionDef[];
	pinned: string[];
	source: "gitops" | "local-signed";
}

export interface RoleGrantDiff {
	roleId: string;
	wants: string[];
	granted: string[];
	missing: string[];
	changed: { name: string; pinned: string; current?: string; reason: string }[];
	unknownWanted: string[];
}

export interface VerifyGrantOpts {
	grantsFile?: string;
	permsDir?: string;
	agentsDir?: string;
	local?: boolean;
}

export function permissionsDir(): string {
	if (process.env.PI_PERMISSIONS_DIR) return process.env.PI_PERMISSIONS_DIR;
	const agentPerms = join(homedir(), ".config", "agent-permissions");
	if (existsSync(agentPerms)) return agentPerms;
	return join(homedir(), ".config", "pi-permissions");
}

export function grantsV2File(): string {
	if (process.env.PI_GRANTS_V2_FILE) return process.env.PI_GRANTS_V2_FILE;
	const agentFile = join(homedir(), ".config", "agent-grants.json");
	if (existsSync(agentFile)) return agentFile;
	return join(agentDir(), "pi-grants.json");
}

/** Auto-detect the unified GitOps `infra/agents` directory when not overridden by legacy env vars. */
export function defaultAgentsDir(): string | undefined {
	if (process.env.AGENT_GRANTS_DIR) return process.env.AGENT_GRANTS_DIR;
	// If explicit legacy overrides are set (e.g. unit tests or custom local setups), don't hijack them.
	if (process.env.PI_GRANTS_V2_FILE || process.env.PI_PERMISSIONS_DIR) return undefined;
	const candidates = [
		join(agentDir(), "pi-projects", "homelab", "repos", "infra", "agents"),
		join(homedir(), "dev", "infra", "agents"),
	];
	for (const c of candidates) {
		if (existsSync(join(c, "grants.json")) || gitHasOriginAgents(c)) return c;
	}
	return undefined;
}

function gitRun(cwd: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", [...SAFE_GIT, "-C", cwd, ...args], {
			encoding: "utf8",
			timeout: 10_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return undefined;
	}
}

function gitRepoInfo(dir: string): { root: string; rel: string; ref: string } | undefined {
	const checkDir = existsSync(dir) ? dir : dirname(dir);
	if (!existsSync(checkDir)) return undefined;
	const root = gitRun(checkDir, ["rev-parse", "--show-toplevel"])?.trim();
	if (!root) return undefined;
	const rel = relative(root, dir).replace(/\\/g, "/");
	if (!rel || rel.startsWith("..")) return undefined;
	const ref =
		gitRun(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim() ||
		(gitRun(root, ["rev-parse", "--verify", "-q", "origin/main"]) ? "origin/main" : undefined) ||
		(gitRun(root, ["rev-parse", "--verify", "-q", "origin/master"]) ? "origin/master" : undefined);
	if (!ref) return undefined;
	return { root, rel, ref };
}

function gitHasOriginAgents(agentsDir: string): boolean {
	const info = gitRepoInfo(agentsDir);
	if (!info) return false;
	return gitRun(info.root, ["cat-file", "-e", `${info.ref}:${info.rel}/grants.json`]) !== undefined;
}

/** Stable JSON (sorted keys) for deterministic hashing and signing. */
export function canonicalJson(value: unknown): string {
	const sort = (v: unknown): unknown =>
		Array.isArray(v)
			? v.map(sort)
			: v && typeof v === "object"
				? Object.fromEntries(
						Object.keys(v as Record<string, unknown>)
							.sort()
							.filter((k) => (v as Record<string, unknown>)[k] !== undefined)
							.map((k) => [k, sort((v as Record<string, unknown>)[k])]),
					)
				: v;
	return JSON.stringify(sort(value));
}

function parseScalar(raw: string): unknown {
	const s = raw.trim();
	if (s === "true") return true;
	if (s === "false") return false;
	if (s === "null" || s === "~") return null;
	if (/^-?\d+$/.test(s)) return Number(s);
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
		if (s.startsWith('"')) {
			try {
				return JSON.parse(s);
			} catch {
				return s.slice(1, -1);
			}
		}
		return s.slice(1, -1).replace(/''/g, "'");
	}
	if (s.startsWith("[") && s.endsWith("]")) {
		const inner = s.slice(1, -1).trim();
		if (!inner) return [];
		return inner.split(",").map((part) => parseScalar(part));
	}
	return s;
}

/** Minimal strict YAML subset parser for permission definitions (objects, lists, scalars, `#` comments, JSON). */
export function parseSimpleYaml(text: string): Record<string, unknown> {
	const trimmed = text.trim();
	if (!trimmed) return {};
	if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Record<string, unknown>;

	const lines = text
		.split(/\r?\n/)
		.map((line) => {
			let inSingle = false;
			let inDouble = false;
			for (let i = 0; i < line.length; i++) {
				const ch = line[i];
				if (ch === "'" && !inDouble) inSingle = !inSingle;
				else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
				else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
					return line.slice(0, i);
				}
			}
			return line;
		})
		.map((line) => line.replace(/\s+$/, ""))
		.filter((line) => line.trim().length > 0);

	let idx = 0;
	const indentOf = (l: string) => l.length - l.trimStart().length;

	function parseBlock(minIndent: number): unknown {
		if (idx >= lines.length) return {};
		const first = lines[idx]!;
		const baseIndent = indentOf(first);
		if (baseIndent < minIndent) return {};

		if (first.trimStart().startsWith("- ")) {
			const arr: unknown[] = [];
			while (idx < lines.length) {
				const line = lines[idx]!;
				const ind = indentOf(line);
				if (ind < baseIndent) break;
				if (ind > baseIndent) throw new Error(`Unexpected indentation in YAML list: "${line.trim()}"`);
				const content = line.trimStart();
				if (!content.startsWith("- ")) break;
				const rest = content.slice(2).trim();
				idx++;
				if (!rest) {
					arr.push(parseBlock(baseIndent + 1));
				} else if (/^[A-Za-z0-9_.-]+\s*:(?:\s|$)/.test(rest)) {
					const colon = rest.indexOf(":");
					const key = rest.slice(0, colon).trim();
					const val = rest.slice(colon + 1).trim();
					const obj: Record<string, unknown> = {};
					obj[key] = val ? parseScalar(val) : parseBlock(baseIndent + 2);
					if (idx < lines.length && indentOf(lines[idx]!) > baseIndent) {
						const more = parseBlock(baseIndent + 1);
						if (more && typeof more === "object" && !Array.isArray(more)) {
							Object.assign(obj, more);
						}
					}
					arr.push(obj);
				} else {
					arr.push(parseScalar(rest));
				}
			}
			return arr;
		}

		const obj: Record<string, unknown> = {};
		while (idx < lines.length) {
			const line = lines[idx]!;
			const ind = indentOf(line);
			if (ind < baseIndent) break;
			if (ind > baseIndent) throw new Error(`Unexpected indentation in YAML mapping: "${line.trim()}"`);
			const content = line.trimStart();
			if (content.startsWith("- ")) break;
			const colon = content.indexOf(":");
			if (colon < 0) throw new Error(`Invalid YAML line: "${content}"`);
			const key = content.slice(0, colon).trim();
			const val = content.slice(colon + 1).trim();
			idx++;
			if (val) {
				obj[key] = parseScalar(val);
			} else if (idx < lines.length && indentOf(lines[idx]!) > baseIndent) {
				obj[key] = parseBlock(baseIndent + 1);
			} else {
				obj[key] = null;
			}
		}
		return obj;
	}

	const parsed = parseBlock(0);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Permission YAML must be a mapping");
	}
	return parsed as Record<string, unknown>;
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
	if (v === undefined || v === null) return [];
	return Array.isArray(v) ? v : [v];
}

function normalizeTargetBlock(
	raw: Record<string, unknown>,
	name: string,
	isTopLevel: boolean,
): PermissionTargetBlock & { providers?: string[]; egress?: EgressRule[]; mounts?: MountRule[] } {
	const providers = [
		...asArray(raw.provider as string | string[] | undefined),
		...asArray(raw.providers as string | string[] | undefined),
	]
		.map((p) => String(p).trim())
		.filter(Boolean);

	const egress: EgressRule[] = asArray(raw.egress as Record<string, unknown> | Record<string, unknown>[] | undefined).map((e) => {
		if (!e || typeof e !== "object") throw new Error(`Permission "${name}": invalid egress entry`);
		const host = String(e.host ?? "").trim();
		const port = Number(e.port);
		if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
			throw new Error(`Permission "${name}": egress requires valid host and port`);
		}
		const protocol = String(e.protocol ?? "rest").trim();
		if (protocol !== "rest" && protocol !== "tcp") {
			throw new Error(`Permission "${name}": unsupported egress protocol "${protocol}"`);
		}
		const accessRaw = String(e.access ?? "read-only").trim();
		const access = accessRaw === "read/write" ? "read-write" : accessRaw;
		if (access !== "read-only" && access !== "read-write" && access !== "full") {
			throw new Error(`Permission "${name}": unsupported egress access "${accessRaw}"`);
		}
		const binaries = asArray(e.binaries as string | string[] | undefined)
			.map((b) => String(b).trim())
			.filter(Boolean);
		const allowEncodedSlash = e.allowEncodedSlash === true || e.allow_encoded_slash === true;
		return {
			host,
			port,
			protocol,
			access,
			...(binaries.length ? { binaries: [...new Set(binaries)].sort() } : {}),
			...(allowEncodedSlash ? { allowEncodedSlash: true } : {}),
		};
	});

	const mounts: MountRule[] = [
		...asArray(raw.mount as Record<string, unknown> | Record<string, unknown>[] | undefined),
		...asArray(raw.mounts as Record<string, unknown> | Record<string, unknown>[] | undefined),
	].map((m) => {
		if (!m || typeof m !== "object") throw new Error(`Permission "${name}": invalid mount entry`);
		const source = String(m.source ?? m.path ?? "").trim();
		if (!source.startsWith("/")) throw new Error(`Permission "${name}": mount source must be an absolute path`);
		const target = String(m.target ?? `/workspace/${basename(source)}`).trim();
		if (!target.startsWith("/")) throw new Error(`Permission "${name}": mount target must be an absolute path`);
		const accessRaw =
			m.readOnly === true || m.read_only === true
				? "read-only"
				: m.readOnly === false || m.read_only === false
					? "read-write"
					: String(m.access ?? "read-only").trim();
		const access = accessRaw === "read/write" ? "read-write" : accessRaw;
		if (access !== "read-only" && access !== "read-write") {
			throw new Error(`Permission "${name}": unsupported mount access "${accessRaw}"`);
		}
		return { source, target, access };
	});

	let environment: Record<string, string> | undefined;
	if (raw.environment != null) {
		if (typeof raw.environment !== "object" || Array.isArray(raw.environment)) {
			throw new Error(`Permission "${name}": environment must be a mapping`);
		}
		const entries = Object.entries(raw.environment as Record<string, unknown>).map(([k, v]) => {
			if (!ENV_KEY.test(k)) throw new Error(`Permission "${name}": invalid env var "${k}"`);
			return [k, String(v)] as [string, string];
		});
		if (entries.length) {
			entries.sort(([a], [b]) => a.localeCompare(b));
			environment = Object.fromEntries(entries);
		}
	}

	const packages = [
		...new Set(
			asArray(raw.packages as string | string[] | undefined)
				.map((p) => String(p).trim())
				.filter(Boolean),
		),
	].sort();

	const middlewares: MiddlewareRule[] = asArray(
		raw.middlewares as Record<string, unknown> | Record<string, unknown>[] | undefined,
	).map((m) => {
		if (!m || typeof m !== "object" || !m.middleware) {
			throw new Error(`Permission "${name}": invalid middleware entry`);
		}
		const hosts = asArray(m.hosts as string | string[] | undefined)
			.map((h) => String(h).trim())
			.filter(Boolean);
		if (!hosts.length) throw new Error(`Permission "${name}": middleware requires hosts`);
		return {
			middleware: String(m.middleware).trim(),
			hosts,
			...(m.config && typeof m.config === "object" ? { config: m.config as Record<string, unknown> } : {}),
		};
	});

	const noop = raw.noop === true;

	if (isTopLevel) {
		return {
			providers: [...new Set(providers)].sort(),
			egress,
			mounts,
			...(environment ? { environment } : {}),
			...(packages.length ? { packages } : {}),
			...(middlewares.length ? { middlewares } : {}),
		};
	}

	const block: PermissionTargetBlock = {};
	if (providers.length) block.providers = [...new Set(providers)].sort();
	if (egress.length) block.egress = egress;
	if (mounts.length) block.mounts = mounts;
	if (environment) block.environment = environment;
	if (packages.length) block.packages = packages;
	if (middlewares.length) block.middlewares = middlewares;
	if (noop) block.noop = true;
	if (!Object.keys(block).length) {
		throw new Error(`Permission "${name}": empty target block (set noop: true if intentional)`);
	}
	return block;
}

export function normalizePermission(raw: Record<string, unknown>, fallbackName: string): PermissionDef {
	const name = String(raw.name ?? fallbackName).trim();
	if (!PERM_NAME.test(name)) throw new Error(`Invalid permission name "${name}"`);

	const top = normalizeTargetBlock(raw, name, true);
	const mac = raw.mac != null ? normalizeTargetBlock(raw.mac as Record<string, unknown>, name, false) : undefined;
	const web = raw.web != null ? normalizeTargetBlock(raw.web as Record<string, unknown>, name, false) : undefined;

	const hasAny =
		(top.providers?.length ?? 0) > 0 ||
		(top.egress?.length ?? 0) > 0 ||
		(top.mounts?.length ?? 0) > 0 ||
		Boolean(top.environment) ||
		(top.packages?.length ?? 0) > 0 ||
		(top.middlewares?.length ?? 0) > 0 ||
		Boolean(mac) ||
		Boolean(web);
	if (!hasAny) {
		throw new Error(`Permission "${name}" must define at least one of provider, egress, or mount`);
	}

	return {
		name,
		providers: top.providers ?? [],
		egress: top.egress ?? [],
		mounts: top.mounts ?? [],
		...(top.environment ? { environment: top.environment } : {}),
		...(top.packages?.length ? { packages: top.packages } : {}),
		...(top.middlewares?.length ? { middlewares: top.middlewares } : {}),
		...(mac ? { mac } : {}),
		...(web ? { web } : {}),
	};
}

/** Resolve a target-aware permission into concrete rules for "mac" or "web". Fails closed if target is omitted on a target-scoped permission. */
export function resolvePermissionForTarget(def: PermissionDef, target: GrantTarget): ResolvedPermissionDef {
	const other: GrantTarget = target === "mac" ? "web" : "mac";
	const block = def[target];
	if (!block && def[other]) {
		throw new Error(`Permission "${def.name}" is defined for "${other}" only and cannot run on "${target}"`);
	}
	return {
		name: def.name,
		providers: [...new Set([...def.providers, ...(block?.providers ?? [])])].sort(),
		egress: [...def.egress, ...(block?.egress ?? [])],
		mounts: [...def.mounts, ...(block?.mounts ?? [])],
		environment: { ...(def.environment ?? {}), ...(block?.environment ?? {}) },
		packages: [...new Set([...(def.packages ?? []), ...(block?.packages ?? [])])].sort(),
		middlewares: [...(def.middlewares ?? []), ...(block?.middlewares ?? [])],
	};
}

/** Deterministic SHA-256 hex digest of a normalized permission definition. */
export function permissionDigest(def: PermissionDef): string {
	return createHash("sha256").update(canonicalJson(def)).digest("hex");
}

export function pinPermission(def: PermissionDef): string {
	return `${def.name}@${permissionDigest(def)}`;
}

export function parsePin(entry: string): { name: string; digest: string } {
	const at = entry.lastIndexOf("@");
	if (at <= 0) throw new Error(`Invalid pinned permission "${entry}": expected <name>@<sha256>`);
	const name = entry.slice(0, at);
	const digest = entry.slice(at + 1);
	if (!PERM_NAME.test(name) || !SHA256_HEX.test(digest)) {
		throw new Error(`Invalid pinned permission "${entry}": expected <name>@<64-hex-sha256>`);
	}
	return { name, digest };
}

export function roleGrantPins(entry: RoleGrantEntry | undefined): string[] | undefined {
	if (!entry) return undefined;
	if (Array.isArray(entry)) return entry;
	if (typeof entry === "object" && Array.isArray(entry.permissions)) return entry.permissions;
	return undefined;
}

/** Load all permission definitions from a filesystem directory (`*.yaml` / `*.yml`). */
export function loadPermissions(dir = permissionsDir()): Map<string, PermissionDef> {
	const map = new Map<string, PermissionDef>();
	if (!existsSync(dir)) return map;
	for (const file of readdirSync(dir).sort()) {
		if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
		const full = join(dir, file);
		const raw = parseSimpleYaml(readFileSync(full, "utf8"));
		const fallback = file.replace(/\.(yaml|yml)$/, "");
		const def = normalizePermission(raw, fallback);
		if (map.has(def.name)) throw new Error(`Duplicate permission "${def.name}" in ${full}`);
		map.set(def.name, def);
	}
	return map;
}

/** Load unified GitOps catalog + grants from `infra/agents` (reading from `origin/main` when git-backed unless `local` is true). */
export function loadGitOpsAgents(
	agentsDir: string,
	{ local = process.env.AGENT_GRANTS_LOCAL === "1" } = {},
): { grants: GrantsV2File; catalog: Map<string, PermissionDef>; origin: string } | undefined {
	const gitInfo = !local ? gitRepoInfo(agentsDir) : undefined;
	if (gitInfo) {
		const rawGrants = gitRun(gitInfo.root, ["show", `${gitInfo.ref}:${gitInfo.rel}/grants.json`]);
		if (rawGrants !== undefined) {
			const parsed = JSON.parse(rawGrants) as GrantsV2File;
			const grants: GrantsV2File = { version: 2, projects: parsed.projects ?? {} };
			const catalog = new Map<string, PermissionDef>();
			const tree = gitRun(gitInfo.root, ["ls-tree", "--name-only", `${gitInfo.ref}:${gitInfo.rel}/permissions`]) ?? "";
			for (const file of tree.split("\n").map((s) => s.trim()).filter(Boolean).sort()) {
				if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
				const content = gitRun(gitInfo.root, ["show", `${gitInfo.ref}:${gitInfo.rel}/permissions/${file}`]);
				if (content === undefined) continue;
				const raw = parseSimpleYaml(content);
				const fallback = file.replace(/\.(yaml|yml)$/, "");
				const def = normalizePermission(raw, fallback);
				if (catalog.has(def.name)) throw new Error(`Duplicate permission "${def.name}" in ${gitInfo.ref}`);
				catalog.set(def.name, def);
			}
			return { grants, catalog, origin: `${gitInfo.ref}:${gitInfo.rel}` };
		}
		// Repo exists but origin/main does not have agents/grants.json yet — do not silently read uncommitted worktree edits unless local=true.
		return undefined;
	}

	const grantsPath = join(agentsDir, "grants.json");
	if (!existsSync(grantsPath)) return undefined;
	const parsed = JSON.parse(readFileSync(grantsPath, "utf8")) as GrantsV2File;
	const grants: GrantsV2File = { version: 2, projects: parsed.projects ?? {} };
	const catalog = loadPermissions(join(agentsDir, "permissions"));
	return { grants, catalog, origin: agentsDir };
}

export function readGrantsV2(file = grantsV2File()): GrantsV2File {
	try {
		const g = JSON.parse(readFileSync(file, "utf8"));
		return { version: 2, projects: g.projects ?? {}, signature: g.signature };
	} catch {
		return { version: 2, projects: {} };
	}
}

export function canonicalGrantsV2(g: GrantsV2File): string {
	const { signature: _, ...rest } = g;
	return canonicalJson(rest);
}

function withTemp<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "pi-grants-v2-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function verifyGrantsV2(g: GrantsV2File): string | undefined {
	if (!g.signature) return "v2 grants are not signed; run /project sign on the Mac";
	if (!existsSync(allowedSignersFile())) return `no trust anchor at ${allowedSignersFile()}`;
	return withTemp((dir) => {
		const sig = join(dir, "sig");
		writeFileSync(sig, g.signature!);
		try {
			execFileSync("ssh-keygen", ["-Y", "verify", "-f", allowedSignersFile(), "-I", PRINCIPAL, "-n", GRANTS_V2_NAMESPACE, "-s", sig], {
				input: canonicalGrantsV2(g),
				stdio: ["pipe", "ignore", "ignore"],
			});
			return undefined;
		} catch {
			return "v2 grant signature is invalid; re-sign with /project sign on the Mac";
		}
	});
}

export function trustedGrantsV2(file = grantsV2File()): { grants: GrantsV2File; problem?: string } {
	const g = readGrantsV2(file);
	const problem = verifyGrantsV2(g);
	return problem ? { grants: { version: 2, projects: {} }, problem } : { grants: g };
}

function signerKey(): string {
	const line = readFileSync(allowedSignersFile(), "utf8")
		.split("\n")
		.find((l) => l.startsWith(`${PRINCIPAL} `));
	if (!line) throw new Error(`No "${PRINCIPAL}" key in ${allowedSignersFile()}`);
	return line.slice(PRINCIPAL.length + 1).trim();
}

export function saveSignedGrantsV2(g: GrantsV2File, file = grantsV2File()): void {
	const payload: GrantsV2File = { version: 2, projects: g.projects };
	const signature = withTemp((dir) => {
		let key = process.env.PI_ROLES_SIGNING_KEY;
		if (!key) {
			key = join(dir, "key.pub");
			writeFileSync(key, `${signerKey()}\n`);
		}
		return execFileSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", GRANTS_V2_NAMESPACE], {
			input: canonicalGrantsV2(payload),
			encoding: "utf8",
		});
	});
	const next: GrantsV2File = { ...payload, signature };
	const problem = verifyGrantsV2(next);
	if (problem) throw new Error(`Signed v2 grants, but signature does not verify: ${problem}`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600 });
}

function lookupProjectRoles(grants: GrantsV2File, projectId: string, projectName?: string): Record<string, RoleGrantEntry> | undefined {
	if (projectName && grants.projects[projectName]?.roles) return grants.projects[projectName]!.roles;
	if (grants.projects[projectId]?.roles) return grants.projects[projectId]!.roles;
	if (projectName) {
		for (const p of Object.values(grants.projects)) {
			if (p?.name === projectName && p.roles) return p.roles;
		}
	}
	return undefined;
}

/** List all v2 granted role IDs for a project across GitOps `infra/agents` and local signed `pi-grants.json`. */
export function listGrantedRolesV2(
	projectId: string,
	projectName: string,
	opts: VerifyGrantOpts = {},
): { roles: string[]; sourceByRole: Record<string, "gitops" | "local-signed"> } {
	const sourceByRole: Record<string, "gitops" | "local-signed"> = {};
	const dir = opts.agentsDir ?? (!opts.grantsFile && !opts.permsDir ? defaultAgentsDir() : undefined);
	if (dir) {
		try {
			const loaded = loadGitOpsAgents(dir, { local: opts.local });
			const roles = loaded ? lookupProjectRoles(loaded.grants, projectId, projectName) : undefined;
			for (const roleId of Object.keys(roles ?? {})) sourceByRole[roleId] = "gitops";
		} catch {}
	}
	const { grants } = trustedGrantsV2(opts.grantsFile);
	const localRoles = lookupProjectRoles(grants, projectId, projectName);
	for (const roleId of Object.keys(localRoles ?? {})) {
		if (!sourceByRole[roleId]) sourceByRole[roleId] = "local-signed";
	}
	return { roles: Object.keys(sourceByRole), sourceByRole };
}

/** True when either GitOps `infra/agents/grants.json` or local `pi-grants.json` (signed or tampered) has an entry for this project + role. */
export function hasV2GrantEntry(
	projectId: string,
	roleId: string,
	file?: string,
	projectName?: string,
	opts: VerifyGrantOpts = {},
): boolean {
	const dir = opts.agentsDir ?? (!file && !opts.grantsFile && !opts.permsDir ? defaultAgentsDir() : undefined);
	if (dir) {
		try {
			const loaded = loadGitOpsAgents(dir, { local: opts.local });
			const roles = loaded ? lookupProjectRoles(loaded.grants, projectId, projectName) : undefined;
			if (roles && Object.prototype.hasOwnProperty.call(roles, roleId)) return true;
		} catch {}
	}
	const g = readGrantsV2(file ?? opts.grantsFile);
	const roles = lookupProjectRoles(g, projectId, projectName);
	return Boolean(roles && Object.prototype.hasOwnProperty.call(roles, roleId));
}

function verifyPinnedList(
	roleId: string,
	pinned: string[],
	catalog: Map<string, PermissionDef>,
	originDesc: string,
	remediateHint: string,
): PermissionDef[] {
	const permissions: PermissionDef[] = [];
	for (const entry of pinned) {
		const { name, digest } = parsePin(entry);
		const def = catalog.get(name);
		if (!def) throw new Error(`Can't start ${roleId}: unknown permission "${name}" (not found in ${originDesc})`);
		const actual = permissionDigest(def);
		if (actual !== digest) {
			throw new Error(`Can't start ${roleId}: permission "${name}" changed since signing/pinning; ${remediateHint}`);
		}
		permissions.push(def);
	}
	return permissions;
}

/**
 * Verify role membership, permission existence, and pinned SHA-256 digests for a v2 role run.
 * Checks unified GitOps `infra/agents` first (when configured/detected), then falls back to local SSH-signed `pi-grants.json`.
 * Throws a plain error on any refusal (tampered, ungranted, unknown permission, or changed definition).
 */
export function verifyRoleGrantV2(
	projectId: string,
	projectName: string,
	roleId: string,
	opts: VerifyGrantOpts = {},
): ResolvedRoleGrantV2 {
	validateRoleId(roleId);

	const dir = opts.agentsDir ?? (!opts.grantsFile && !opts.permsDir ? defaultAgentsDir() : undefined);
	if (dir) {
		const loaded = loadGitOpsAgents(dir, { local: opts.local });
		if (loaded) {
			const roles = lookupProjectRoles(loaded.grants, projectId, projectName);
			const pinned = roleGrantPins(roles?.[roleId]);
			if (pinned) {
				const permissions = verifyPinnedList(
					roleId,
					pinned,
					loaded.catalog,
					loaded.origin,
					"update pins in infra/agents/grants.json with agent-grant",
				);
				return { roleId, permissions, pinned, source: "gitops" };
			}
			// If explicitly passed agentsDir, fail closed here rather than silently falling back.
			if (opts.agentsDir) {
				throw new Error(`${roleId} is not granted to ${projectName} in ${loaded.origin}. Grant via agent-grant add ${projectName} ${roleId} <perm> --pr.`);
			}
		} else if (opts.agentsDir) {
			throw new Error(`Can't start ${roleId}: no grants.json found in ${opts.agentsDir}`);
		}
	}

	const { grants, problem } = trustedGrantsV2(opts.grantsFile);
	if (problem) throw new Error(`Can't start ${roleId}: ${problem}`);
	const roles = lookupProjectRoles(grants, projectId, projectName);
	const pinned = roleGrantPins(roles?.[roleId]);
	if (!pinned) {
		throw new Error(`${roleId} is not granted in v2 grants for ${projectName}. Grant via agent-grant add or /project grant ${roleId}.`);
	}

	const catalog = loadPermissions(opts.permsDir);
	const permissions = verifyPinnedList(
		roleId,
		pinned,
		catalog,
		opts.permsDir ?? permissionsDir(),
		"re-sign with /project sign",
	);
	return { roleId, permissions, pinned, source: "local-signed" };
}

/** Compare a role's `wants` against its v2 grant and current permission definitions (for `/project sign`). */
export function diffRoleGrantV2(
	roleId: string,
	wants: string[],
	pinnedEntry: RoleGrantEntry | undefined,
	catalog: Map<string, PermissionDef>,
): RoleGrantDiff {
	const pinned = roleGrantPins(pinnedEntry) ?? [];
	const grantedNames: string[] = [];
	const changed: RoleGrantDiff["changed"] = [];
	for (const entry of pinned) {
		try {
			const { name, digest } = parsePin(entry);
			grantedNames.push(name);
			const def = catalog.get(name);
			if (!def) {
				changed.push({ name, pinned: digest, reason: "missing definition" });
			} else {
				const current = permissionDigest(def);
				if (current !== digest) changed.push({ name, pinned: digest, current, reason: "definition changed" });
			}
		} catch {
			changed.push({ name: entry, pinned: "", reason: "invalid pin" });
		}
	}
	const grantedSet = new Set(grantedNames);
	const missing = wants.filter((w) => !grantedSet.has(w));
	const unknownWanted = wants.filter((w) => !catalog.has(w));
	return { roleId, wants, granted: grantedNames, missing, changed, unknownWanted };
}
