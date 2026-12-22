// Roles and signed grants (docs/agent-roles.md, docs/agent-roles-plan.md M2).
//
// - A role is `<repo>/.pi/roles/<role>.json`, read from origin's default branch, so it changes only by a merge.
// - Grants live in `~/.pi/agent/pi-roles.json`, signed with Bryan's SSH key (1Password agent, Touch ID). The trust
//   anchor (allowed_signers) lives outside dotfiles and outside every sandbox mount.
// - Unsigned or badly signed grants count as no grants. Once a trust anchor exists, an unsigned file with grants counts
//   as tampered (deleting the signature must not turn the sandbox off).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentDir, type Project, ROLE_RUN_PREFIX, SAFE_GIT } from "./store.ts";
import { listGrantedRolesV2 } from "./grants-v2.ts";

const NAMESPACE = "pi-roles";
const PRINCIPAL = "pi-roles";
const ROLE_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

export interface Role {
	description?: string;
	/** v2 OpenShell roles: permission names defined in infra/agents/permissions/*.yaml */
	wants?: string[];
	/** Hostnames the sandbox may reach, on top of the default tooling hosts */
	egress?: string[];
	/** Secrets injected as placeholders, only for the listed hosts */
	secrets?: Record<string, { hosts: string[] }>;
	/** Host-side actions run by pi-secret-broker */
	broker?: Record<string, BrokerAction>;
	/** Extra host tools allowed in the sandboxed session */
	tools?: string[];
}

export interface BrokerAction {
	description?: string;
	/** argv; `{arg}` placeholders are filled from validated args */
	run: string[];
	/** Directory relative to the repo checkout the action runs in */
	cwd?: string;
	/** Secret names (resolved from the role's sources) passed as env */
	env?: string[];
	/** auto runs without asking; ask confirms with Bryan first */
	approve?: "auto" | "ask";
	/** Allowed args: name -> regex the value must fully match */
	args?: Record<string, string>;
}

export interface ProjectGrant {
	name: string;
	/** Run this project's interactive sessions in the sandbox */
	sandbox?: boolean;
	/** Role for sessions that don't name one */
	default?: string;
	roles: string[];
}

export interface GrantsFile {
	projects: Record<string, ProjectGrant>;
	/** Per role: secret name -> source (`keychain:<service>`, `op://...`, `env:NAME`, `file:path`) */
	sources: Record<string, Record<string, string>>;
	signature?: string;
}

export function rolesFile(): string {
	return process.env.PI_ROLES_FILE || join(agentDir(), "pi-roles.json");
}

export function allowedSignersFile(): string {
	return process.env.PI_ROLES_ALLOWED_SIGNERS || join(homedir(), ".local", "state", "pi-roles", "allowed_signers");
}

export function validateRoleId(id: string): string {
	if (!ROLE_ID.test(id)) throw new Error(`Invalid role "${id}": use <repo>/<role>.`);
	return id;
}

/** Stable JSON (sorted keys) of everything but the signature. */
export function canonical(g: GrantsFile): string {
	const { signature: _, ...rest } = g;
	const sort = (v: unknown): unknown =>
		Array.isArray(v)
			? v.map(sort)
			: v && typeof v === "object"
				? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as any)[k])]))
				: v;
	return JSON.stringify(sort(rest));
}

export function readGrants(): GrantsFile {
	try {
		const g = JSON.parse(readFileSync(rolesFile(), "utf8"));
		return { projects: g.projects ?? {}, sources: g.sources ?? {}, signature: g.signature };
	} catch {
		return { projects: {}, sources: {} };
	}
}

function withTemp<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "pi-roles-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Why the grants file can't be trusted, or undefined when it can. */
export function verifyGrants(g: GrantsFile): string | undefined {
	if (!g.signature) return "grants are not signed; run /project grant on the Mac";
	if (!existsSync(allowedSignersFile())) return `no trust anchor at ${allowedSignersFile()}`;
	return withTemp((dir) => {
		const sig = join(dir, "sig");
		writeFileSync(sig, g.signature!);
		try {
			execFileSync("ssh-keygen", ["-Y", "verify", "-f", allowedSignersFile(), "-I", PRINCIPAL, "-n", NAMESPACE, "-s", sig], {
				input: canonical(g),
				stdio: ["pipe", "ignore", "ignore"],
			});
			return undefined;
		} catch {
			return "grant signature is invalid; re-sign with /project grant on the Mac";
		}
	});
}

/** Trusted grants: the signed file, or empty when unsigned/invalid. */
export function trustedGrants(): { grants: GrantsFile; problem?: string } {
	const g = readGrants();
	const problem = verifyGrants(g);
	return problem ? { grants: { projects: {}, sources: {} }, problem } : { grants: g };
}

export type GrantsStatus = "ok" | "none" | "unsigned" | "tampered";

/** ok: signed and verified. tampered: a signature that fails, or no signature on a machine that has signed before. */
export function grantsStatus(g: GrantsFile, problem: string | undefined, anchor = existsSync(allowedSignersFile())): GrantsStatus {
	if (!problem) return "ok";
	if (g.signature) return "tampered";
	if (!Object.keys(g.projects).length) return "none";
	return anchor ? "tampered" : "unsigned";
}

/** Warning shown once at session start, or undefined when grants are fine or absent. */
export function grantsNotice(status: GrantsStatus): string | undefined {
	if (status === "unsigned") return "pi-projects: role grants are not signed, so roles are off. Run /project sign.";
	if (status === "tampered")
		return `pi-projects: role grants failed their signature check, so roles are off and the sandbox is on. Run /project sign after checking ${rolesFile()}.`;
	return undefined;
}

function signerKey(): string {
	const line = readFileSync(allowedSignersFile(), "utf8")
		.split("\n")
		.find((l) => l.startsWith(`${PRINCIPAL} `));
	if (!line) throw new Error(`No "${PRINCIPAL}" key in ${allowedSignersFile()}`);
	return line.slice(PRINCIPAL.length + 1).trim();
}

/** First key in the SSH agent (1Password), for setting up the trust anchor. */
export function agentKeys(): string[] {
	try {
		return execFileSync("ssh-add", ["-L"], { encoding: "utf8" }).split("\n").filter((l) => l.startsWith("ssh-"));
	} catch {
		return [];
	}
}

export function writeTrustAnchor(key: string): void {
	const file = allowedSignersFile();
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${PRINCIPAL} ${key.trim()}\n`, { mode: 0o600 });
}

/** Signs and writes the grants file. Signing uses the SSH agent (Touch ID with 1Password). */
export function saveSignedGrants(g: GrantsFile): void {
	const signature = withTemp((dir) => {
		// PI_ROLES_SIGNING_KEY: a private key file; default is the agent key matching the trust anchor.
		let key = process.env.PI_ROLES_SIGNING_KEY;
		if (!key) {
			key = join(dir, "key.pub");
			writeFileSync(key, `${signerKey()}\n`);
		}
		return execFileSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", NAMESPACE], { input: canonical(g), encoding: "utf8" });
	});
	const next = { ...g, signature };
	const problem = verifyGrants(next);
	if (problem) throw new Error(`Signed, but the signature does not verify: ${problem}`);
	mkdirSync(dirname(rolesFile()), { recursive: true });
	writeFileSync(rolesFile(), `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600 });
}

function git(cwd: string, args: string[], timeout = 20_000): string {
	return execFileSync("git", [...SAFE_GIT, "-C", cwd, ...args], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** origin's default branch, e.g. origin/main. */
function originDefault(repo: string): string {
	try {
		return git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
	} catch {
		for (const b of ["origin/main", "origin/master"]) {
			try {
				git(repo, ["rev-parse", "--verify", "-q", b]);
				return b;
			} catch {}
		}
		throw new Error(`${repo} has no origin default branch`);
	}
}

function isPureV2Role(r: Role): boolean {
	return Array.isArray(r.wants) && !r.egress && !r.secrets && !r.broker && !r.tools;
}

function showRoleFile(dir: string, ref: string, role: string): Role | undefined {
	for (const rel of [`.agents/roles/${role}.json`, `.pi/roles/${role}.json`]) {
		try {
			return JSON.parse(git(dir, ["show", `${ref}:${rel}`])) as Role;
		} catch {}
	}
	return undefined;
}

/** The role file as merged on origin's default branch (fetches first unless fetch is false). Checks .agents/roles/ first, then .pi/roles/. */
export function loadRole(project: Project, roleId: string, { fetch = true } = {}): Role {
	const [repo, role] = validateRoleId(roleId).split("/");
	const dir = join(project.path, "repos", repo);
	if (!existsSync(join(dir, ".git"))) throw new Error(`Role ${roleId}: repos/${repo} is not cloned in ${project.name}`);
	if (fetch) {
		try {
			git(dir, ["fetch", "-q", "origin"], 60_000);
		} catch {
			// offline: use the last fetched origin
		}
	}
	const ref = originDefault(dir);
	const merged = showRoleFile(dir, ref, role);
	if (merged) return merged;
	// Unmerged v2 role branch fallback: v2 role files carry only advisory description/wants
	// (permissions are enforced strictly by pinned grants in infra/agents/grants.json).
	const candidates = process.env.PI_ROLES_REF
		? [process.env.PI_ROLES_REF]
		: git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
				.split("\n")
				.filter(Boolean);
	for (const branch of candidates) {
		const parsed = showRoleFile(dir, branch, role);
		if (parsed && isPureV2Role(parsed)) return parsed;
	}
	throw new Error(`Role ${roleId}: no .agents/roles/${role}.json or .pi/roles/${role}.json on ${ref}`);
}

export interface SessionRole {
	/** The project's signed grant, if any */
	grant?: ProjectGrant;
	/** Roles granted via v2 GitOps grants (infra/agents/grants.json) for this project */
	v2Roles?: string[];
	/** Role this session runs as (PI_ROLE or the grant's default) */
	roleId?: string;
	role?: Role;
	/** Run tools in the sandbox */
	sandbox: boolean;
	/** Why the role or grants aren't usable */
	problem?: string;
	/** Warning for the user when grants are unsigned or tampered */
	notice?: string;
}

/** What a session in this project runs as. PI_ROLE (role runs) must be granted; otherwise the default role. */
export function sessionRole(project: Project, env: NodeJS.ProcessEnv = process.env, opts = { fetch: true }): SessionRole {
	const { grants, problem } = trustedGrants();
	const grant = grants.projects[project.id];
	const v2List = listGrantedRolesV2(project.id, project.name).roles;
	const v2Roles = v2List.length ? v2List : undefined;
	const requested = env.PI_ROLE;
	// Tampered grants fail closed into the sandbox.
	const status = grantsStatus(readGrants(), problem);
	const out: SessionRole = { grant, v2Roles, sandbox: !!requested || !!grant?.sandbox || status === "tampered", problem, notice: grantsNotice(status) };
	const roleId = requested || grant?.default;
	if (!roleId) return out;
	if (!grant?.roles.includes(roleId)) return { ...out, problem: problem ?? `role ${roleId} is not granted to ${project.name}` };
	try {
		return { ...out, roleId, role: loadRole(project, roleId, opts) };
	} catch (e) {
		return { ...out, problem: (e as Error).message };
	}
}

/** Session name for a role run: "<role>: <first line of the task, cut to ~60 chars on a word boundary>". */
export function runName(role: string, task: string, max = 60): string {
	const short = role.split("/").pop() ?? role;
	let line = task.trim().split("\n")[0].trim();
	if (line.length > max) {
		const cut = line.slice(0, max + 1).lastIndexOf(" ");
		line = `${line.slice(0, cut > max / 2 ? cut : max).trimEnd()}…`;
	}
	return line ? `${short}: ${line}` : short;
}

/**
 * The role part of a project's system-prompt text. An unsandboxed session with signed grants lists the granted roles
 * (with `describe`'s descriptions) and nudges work that fits one to role_agent.
 */
export function roleLines(r: SessionRole | undefined, describe: (roleId: string) => string | undefined = () => undefined): string[] {
	if (!r) return [];
	const out: string[] = [];
	if (r.sandbox) {
		out.push(
			"",
			"Sandbox: your tools run in a VM. repos/<repo> main checkouts are read-only; make changes in a worktree",
			"(project_worktree). Network access is limited to an allowlist; a 403 'blocked by policy' means the host is not allowed.",
		);
	}
	if (r.roleId) out.push(`Role: ${r.roleId}${r.role?.description ? ` (${r.role.description})` : ""}.`);
	const allGranted = [...new Set([...(r.grant?.roles ?? []), ...(r.v2Roles ?? [])])];
	if (!r.sandbox && allGranted.length) {
		out.push(
			"",
			"Granted roles (role_agent):",
			...allGranted.map((id) => {
				const d = describe(id);
				return `- ${id}${d ? `: ${d}` : ""}`;
			}),
			"Prefer role_agent for work that fits one of these roles: it runs sandboxed with only that role's credentials.",
			"Do the work yourself when it needs access no role has.",
		);
	} else {
		const others = allGranted.filter((x) => x !== r.roleId);
		if (others.length) out.push(`Granted roles you can delegate to with role_agent: ${others.join(", ")}.`);
	}
	if (r.role?.broker && Object.keys(r.role.broker).length) {
		out.push(`Host actions (broker_run): ${Object.entries(r.role.broker).map(([k, a]) => `${k}${a.description ? ` (${a.description})` : ""}`).join(", ")}.`);
	}
	if (r.problem) out.push(`Roles: ${r.problem}.`);
	return out;
}

/** First message and env for a role run started by role_agent. */
export function roleRunStart(role: string, projectName: string, task: string): { msg: string; env: Record<string, string> } {
	return {
		msg: `${ROLE_RUN_PREFIX}${role} for project ${projectName}, started by another session to do one task. Nobody is watching this session; when you're done, end with a short summary of what you did, what you pushed, and anything left undone.\n\nTask:\n${task}`,
		// Role runs stay local: their reply already reaches the calling session, so they'd only crowd the synced lists.
		env: { PI_ROLE: role, PI_SYNC_ALL_SESSIONS: "off" },
	};
}
