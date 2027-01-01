import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { validateRoleId } from "./roles.ts";
import { agentDir } from "./store.ts";

const PERM_NAME = /^[a-z0-9][a-z0-9._:-]*$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_METHOD = /^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/;
const AUTHORITY_TARGET = /^[a-z0-9][a-z0-9-]{0,31}\/pi:(?:\*|[a-z0-9][a-z0-9._-]{0,127})$/;
const AUTHORITY_NOTE_MAX = 400;
const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function normalizeAuthority(rawAuthority: unknown, permName: string): AuthorityRule {
	if (typeof rawAuthority !== "object" || rawAuthority === null || Array.isArray(rawAuthority)) {
		throw new Error(`Permission "${permName}": authority must be a mapping`);
	}
	const authRaw = rawAuthority as Record<string, unknown>;
	const level = String(authRaw.level ?? "").trim();
	if (level !== "instruct" && level !== "delegate") {
		throw new Error(`Permission "${permName}": unsupported authority level "${authRaw.level}"`);
	}
	const targets = [
		...new Set(
			asArray(authRaw.targets as string | string[] | undefined)
				.map((t) => String(t).trim().toLowerCase())
				.filter(Boolean),
		),
	].sort();
	if (!targets.length) {
		throw new Error(`Permission "${permName}": authority requires at least one target`);
	}
	for (const target of targets) {
		if (!AUTHORITY_TARGET.test(target)) {
			throw new Error(
				`Permission "${permName}": invalid authority target "${target}" (expected <host>/pi:* or <host>/pi:<slug>)`,
			);
		}
	}
	if (typeof authRaw.note !== "string") {
		throw new Error(`Permission "${permName}": authority requires a string note`);
	}
	const note = authRaw.note.trim();
	if (!note || note.length > AUTHORITY_NOTE_MAX || hasControlChar(note)) {
		throw new Error(
			`Permission "${permName}": authority.note must be a single line of 1-${AUTHORITY_NOTE_MAX} printable characters`,
		);
	}
	return { level, targets, note };
}

export interface EgressHttpRule {
	method: string;
	path: string;
}

export interface EgressRule {
	host: string;
	port: number;
	protocol: "rest" | "tcp";
	access?: "read-only" | "read-write" | "full";
	rules?: EgressHttpRule[];
	binaries?: string[];
	allowEncodedSlash?: boolean;
}

export interface MiddlewareRule {
	middleware: string;
	hosts: string[];
	config?: Record<string, unknown>;
}

export type AuthorityLevel = "instruct" | "delegate";

export interface AuthorityRule {
	level: AuthorityLevel;
	targets: string[];
	note: string;
}

export interface PermissionDef {
	name: string;
	providers: string[];
	egress: EgressRule[];
	environment?: Record<string, string>;
	packages?: string[];
	middlewares?: MiddlewareRule[];
	authority?: AuthorityRule;
}

export interface RoleGrantSpec {
	permissions: string[];
	web?: Record<string, unknown>;
	description?: string;
}

export type RoleGrantEntry = string[] | RoleGrantSpec;

export interface ProjectGrantV2 {
	name?: string;
	roles: Record<string, RoleGrantEntry>;
}

export interface GrantsV2File {
	version: 2;
	projects: Record<string, ProjectGrantV2>;
}

export interface ResolvedRoleGrantV2 {
	roleId: string;
	permissions: PermissionDef[];
	pinned: string[];
	origin: string;
}

export interface VerifyGrantOpts {
	agentsDir?: string;
	local?: boolean;
}

export function defaultAgentsDir(): string | undefined {
	if (process.env.AGENT_GRANTS_DIR) return process.env.AGENT_GRANTS_DIR;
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
	const exists = existsSync(dir);
	const checkDir = exists ? dir : dirname(dir);
	if (!existsSync(checkDir)) return undefined;
	const resolvedDir = exists ? realpathSync(dir) : join(realpathSync(checkDir), basename(dir));
	const root = gitRun(checkDir, ["rev-parse", "--show-toplevel"])?.trim();
	if (!root) return undefined;
	const resolvedRoot = existsSync(root) ? realpathSync(root) : root;
	const rel = relative(resolvedRoot, resolvedDir).replace(/\\/g, "/");
	if (!rel || rel.startsWith("..")) return undefined;
	const ref =
		gitRun(resolvedRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim() ||
		(gitRun(resolvedRoot, ["rev-parse", "--verify", "-q", "origin/main"]) ? "origin/main" : undefined) ||
		(gitRun(resolvedRoot, ["rev-parse", "--verify", "-q", "origin/master"]) ? "origin/master" : undefined);
	if (!ref) return undefined;
	return { root: resolvedRoot, rel, ref };
}

function gitHasOriginAgents(agentsDir: string): boolean {
	const info = gitRepoInfo(agentsDir);
	if (!info) return false;
	return gitRun(info.root, ["cat-file", "-e", `${info.ref}:${info.rel}/grants.json`]) !== undefined;
}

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

function normalizeEgressRules(rawRules: unknown, name: string): EgressHttpRule[] {
	return asArray(rawRules as Record<string, unknown> | Record<string, unknown>[] | undefined).map((r) => {
		if (!r || typeof r !== "object") throw new Error(`Permission "${name}": invalid egress rule entry`);
		const method = String(r.method ?? "").trim().toUpperCase();
		const path = String(r.path ?? "").trim();
		if (!HTTP_METHOD.test(method)) throw new Error(`Permission "${name}": unsupported egress rule method "${r.method}"`);
		if (!path.startsWith("/")) throw new Error(`Permission "${name}": egress rule path must start with "/"`);
		return { method, path };
	});
}

export function normalizePermission(raw: Record<string, unknown>, fallbackName: string): PermissionDef {
	const name = String(raw.name ?? fallbackName).trim();
	if (!PERM_NAME.test(name)) throw new Error(`Invalid permission name "${name}"`);
	if (raw.mac != null || raw.web != null) {
		throw new Error(`Permission "${name}": runner-specific mac/web blocks are not allowed`);
	}
	if (raw.mount != null || raw.mounts != null) {
		throw new Error(`Permission "${name}": host bind mounts are not allowed`);
	}

	const providers = [
		...new Set(
			[
				...asArray(raw.provider as string | string[] | undefined),
				...asArray(raw.providers as string | string[] | undefined),
			]
				.map((p) => String(p).trim())
				.filter(Boolean),
		),
	].sort();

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
		const rules = e.rules != null ? normalizeEgressRules(e.rules, name) : [];
		if (rules.length) {
			if (protocol !== "rest") throw new Error(`Permission "${name}": egress rules require protocol "rest"`);
			if (e.access != null) throw new Error(`Permission "${name}": egress cannot set both access and rules`);
		}
		let access: "read-only" | "read-write" | "full" | undefined;
		if (!rules.length) {
			const accessRaw = String(e.access ?? "read-only").trim();
			const normalized = accessRaw === "read/write" ? "read-write" : accessRaw;
			if (normalized !== "read-only" && normalized !== "read-write" && normalized !== "full") {
				throw new Error(`Permission "${name}": unsupported egress access "${accessRaw}"`);
			}
			access = normalized;
		}
		const binaries = asArray(e.binaries as string | string[] | undefined)
			.map((b) => String(b).trim())
			.filter(Boolean);
		const allowEncodedSlash = e.allowEncodedSlash === true || e.allow_encoded_slash === true;
		return {
			host,
			port,
			protocol,
			...(rules.length ? { rules } : { access }),
			...(binaries.length ? { binaries: [...new Set(binaries)].sort() } : {}),
			...(allowEncodedSlash ? { allowEncodedSlash: true } : {}),
		};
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

	const authority = raw.authority != null ? normalizeAuthority(raw.authority, name) : undefined;

	const hasAny =
		providers.length > 0 ||
		egress.length > 0 ||
		Boolean(environment) ||
		packages.length > 0 ||
		middlewares.length > 0 ||
		Boolean(authority);
	if (!hasAny) {
		throw new Error(`Permission "${name}" must define at least one capability`);
	}

	return {
		name,
		providers,
		egress,
		...(environment ? { environment } : {}),
		...(packages.length ? { packages } : {}),
		...(middlewares.length ? { middlewares } : {}),
		...(authority ? { authority } : {}),
	};
}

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

export function loadPermissions(dir: string): Map<string, PermissionDef> {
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
		return undefined;
	}

	const grantsPath = join(agentsDir, "grants.json");
	if (!existsSync(grantsPath)) return undefined;
	const parsed = JSON.parse(readFileSync(grantsPath, "utf8")) as GrantsV2File;
	const grants: GrantsV2File = { version: 2, projects: parsed.projects ?? {} };
	const catalog = loadPermissions(join(agentsDir, "permissions"));
	return { grants, catalog, origin: agentsDir };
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

export function listGrantedRolesV2(
	projectId: string,
	projectName: string,
	opts: VerifyGrantOpts = {},
): { roles: string[]; origin?: string } {
	const dir = opts.agentsDir ?? defaultAgentsDir();
	if (!dir) return { roles: [] };
	try {
		const loaded = loadGitOpsAgents(dir, { local: opts.local });
		if (!loaded) return { roles: [] };
		const roles = lookupProjectRoles(loaded.grants, projectId, projectName);
		return { roles: Object.keys(roles ?? {}), origin: loaded.origin };
	} catch {
		return { roles: [] };
	}
}

export function hasV2GrantEntry(
	projectId: string,
	roleId: string,
	projectName?: string,
	opts: VerifyGrantOpts = {},
): boolean {
	const dir = opts.agentsDir ?? defaultAgentsDir();
	if (!dir) return false;
	try {
		const loaded = loadGitOpsAgents(dir, { local: opts.local });
		const roles = loaded ? lookupProjectRoles(loaded.grants, projectId, projectName) : undefined;
		return Boolean(roles && Object.prototype.hasOwnProperty.call(roles, roleId));
	} catch {
		return false;
	}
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
			throw new Error(`Can't start ${roleId}: permission "${name}" changed since pinning; ${remediateHint}`);
		}
		if (def.authority) {
			throw new Error(`Can't start ${roleId}: roles may not pin authority permission "${name}" (primes only)`);
		}
		permissions.push(def);
	}
	return permissions;
}

export function verifyRoleGrantV2(
	projectId: string,
	projectName: string,
	roleId: string,
	opts: VerifyGrantOpts = {},
): ResolvedRoleGrantV2 {
	validateRoleId(roleId);

	const dir = opts.agentsDir ?? defaultAgentsDir();
	if (!dir) {
		throw new Error(
			`Can't start ${roleId}: no infra/agents catalog found (set AGENT_GRANTS_DIR or clone homelab/repos/infra).`,
		);
	}
	const loaded = loadGitOpsAgents(dir, { local: opts.local });
	if (!loaded) {
		throw new Error(
			`Can't start ${roleId}: no grants.json found in ${dir} (merge agents/ to origin/main or set AGENT_GRANTS_LOCAL=1).`,
		);
	}
	const roles = lookupProjectRoles(loaded.grants, projectId, projectName);
	const pinned = roleGrantPins(roles?.[roleId]);
	if (!pinned) {
		throw new Error(
			`${roleId} is not granted to ${projectName} in ${loaded.origin}. Grant via \`writ grant ${projectName} ${roleId} <perm> --pr\`.`,
		);
	}
	const permissions = verifyPinnedList(
		roleId,
		pinned,
		loaded.catalog,
		loaded.origin,
		"re-pin in infra/agents/grants.json with `writ repin --pr`",
	);
	return { roleId, permissions, pinned, origin: loaded.origin };
}
