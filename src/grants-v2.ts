// Grants v2 and admin-defined permissions (openshell-mac-plan.md Phase 2).
//
// - Permissions live in `~/.config/pi-permissions/*.yaml` (PI_PERMISSIONS_DIR), each naming providers, egress rules,
//   and/or host mounts.
// - Grants live in `~/.pi/agent/pi-grants.json` (PI_GRANTS_V2_FILE), signed with `ssh-keygen -Y` under its own
//   namespace (`pi-grants-v2`) using the same trust anchor as `pi-roles.json`.
// - Each granted permission is pinned as `<name>@<sha256>` of its normalized definition at signing time so edits to
//   permission files require re-signing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { allowedSignersFile, validateRoleId } from "./roles.ts";
import { agentDir } from "./store.ts";

export const GRANTS_V2_NAMESPACE = "pi-grants-v2";
const PRINCIPAL = "pi-roles";
const PERM_NAME = /^[a-z0-9][a-z0-9._:-]*$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

export interface EgressRule {
	host: string;
	port: number;
	protocol: "rest" | "tcp";
	access: "read-only" | "read-write";
	binaries?: string[];
}

export interface MountRule {
	source: string;
	target: string;
	access: "read-only" | "read-write";
}

export interface PermissionDef {
	name: string;
	providers: string[];
	egress: EgressRule[];
	mounts: MountRule[];
}

export interface ProjectGrantV2 {
	name: string;
	/** roleId ("<repo>/<role>") -> pinned permission list ("<perm>@<sha256>") */
	roles: Record<string, string[]>;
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
}

export interface RoleGrantDiff {
	roleId: string;
	wants: string[];
	granted: string[];
	missing: string[];
	changed: { name: string; pinned: string; current?: string; reason: string }[];
	unknownWanted: string[];
}

export function permissionsDir(): string {
	return process.env.PI_PERMISSIONS_DIR || join(homedir(), ".config", "pi-permissions");
}

export function grantsV2File(): string {
	return process.env.PI_GRANTS_V2_FILE || join(agentDir(), "pi-grants.json");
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
			// Strip `#` comments outside quotes.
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
				} else if (rest.includes(":") && !rest.startsWith('"') && !rest.startsWith("'") && !rest.startsWith("[")) {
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

function normalizePermission(raw: Record<string, unknown>, fallbackName: string): PermissionDef {
	const name = String(raw.name ?? fallbackName).trim();
	if (!PERM_NAME.test(name)) throw new Error(`Invalid permission name "${name}"`);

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
		if (access !== "read-only" && access !== "read-write") {
			throw new Error(`Permission "${name}": unsupported egress access "${accessRaw}"`);
		}
		const binaries = asArray(e.binaries as string | string[] | undefined)
			.map((b) => String(b).trim())
			.filter(Boolean);
		return {
			host,
			port,
			protocol,
			access,
			...(binaries.length ? { binaries: [...new Set(binaries)].sort() } : {}),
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

	if (!providers.length && !egress.length && !mounts.length) {
		throw new Error(`Permission "${name}" must define at least one of provider, egress, or mount`);
	}

	return {
		name,
		providers: [...new Set(providers)].sort(),
		egress,
		mounts,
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

/** Load all permission definitions from `~/.config/pi-permissions/*.{yaml,yml}`. */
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

/** True when `pi-grants.json` (signed or tampered) has an entry for this project + role. */
export function hasV2GrantEntry(projectId: string, roleId: string, file = grantsV2File()): boolean {
	const g = readGrantsV2(file);
	return Boolean(g.projects[projectId]?.roles && Object.prototype.hasOwnProperty.call(g.projects[projectId]!.roles, roleId));
}

/**
 * Verify signature, role membership, permission existence, and pinned digests for a v2 role run.
 * Throws a plain error on any refusal (tampered, ungranted, unknown permission, or changed definition).
 */
export function verifyRoleGrantV2(
	projectId: string,
	projectName: string,
	roleId: string,
	opts: { grantsFile?: string; permsDir?: string } = {},
): ResolvedRoleGrantV2 {
	validateRoleId(roleId);
	const { grants, problem } = trustedGrantsV2(opts.grantsFile);
	if (problem) throw new Error(`Can't start ${roleId}: ${problem}`);
	const pinned = grants.projects[projectId]?.roles?.[roleId];
	if (!pinned) throw new Error(`${roleId} is not granted in v2 grants for ${projectName}. Run /project grant ${roleId}.`);

	const catalog = loadPermissions(opts.permsDir);
	const permissions: PermissionDef[] = [];
	for (const entry of pinned) {
		const { name, digest } = parsePin(entry);
		const def = catalog.get(name);
		if (!def) throw new Error(`Can't start ${roleId}: unknown permission "${name}" (not found in ${opts.permsDir ?? permissionsDir()})`);
		const actual = permissionDigest(def);
		if (actual !== digest) {
			throw new Error(`Can't start ${roleId}: permission "${name}" changed since signing; re-sign with /project sign`);
		}
		permissions.push(def);
	}
	return { roleId, permissions, pinned };
}

/** Compare a role's `wants` against its signed v2 grant and current permission definitions (for `/project sign`). */
export function diffRoleGrantV2(
	roleId: string,
	wants: string[],
	pinned: string[] | undefined,
	catalog: Map<string, PermissionDef>,
): RoleGrantDiff {
	const grantedNames: string[] = [];
	const changed: RoleGrantDiff["changed"] = [];
	for (const entry of pinned ?? []) {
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
