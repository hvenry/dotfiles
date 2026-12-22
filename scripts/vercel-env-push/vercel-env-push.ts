// vercel-env-push: make a Vercel project's env vars match 1Password Environments.
//
//   vercel-env-push [target...] [--apply]
//
// Run from a repo root containing vercel-env.json:
//   { "projectId": "prj_...", "teamId": "team_...", "token": "op://Dev/vercel-env-push-<project>/credential",
//     "environments": { "production": "<1Password Environment id>" } }
// Dry run by default (names only, never values). --apply writes adds and updates as
// Sensitive, never deletes a var, and never redeploys: it prints the redeploy command.
// Token: $VERCEL_TOKEN (e.g. in CI), else the config's op:// reference, one token per project.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { plan, pushable, type Action, type Secret, type Target, type VercelVar } from "./plan.ts";

const API = "https://api.vercel.com";
const TARGETS: Target[] = ["production", "preview", "development"];

interface Config {
  projectId: string;
  teamId: string;
  token: string;
  environments: Partial<Record<Target, string>>;
}

function fail(msg: string): never {
  console.error(`vercel-env-push: ${msg}`);
  process.exit(1);
}

function readConfig(): Config {
  let cfg: Config;
  try {
    cfg = JSON.parse(readFileSync("vercel-env.json", "utf8"));
  } catch (e) {
    fail(`cannot read ./vercel-env.json (${(e as Error).message})`);
  }
  if (!cfg.projectId?.startsWith("prj_") || !cfg.teamId?.startsWith("team_")) {
    fail("vercel-env.json needs projectId (prj_...) and teamId (team_...)");
  }
  if (!cfg.token?.startsWith("op://")) fail("vercel-env.json needs token, an op:// reference to the Vercel token");
  for (const t of Object.keys(cfg.environments ?? {})) {
    if (!TARGETS.includes(t as Target)) fail(`unknown target "${t}" in vercel-env.json`);
  }
  return cfg;
}

// Values travel over op's stdout into this process only, never through argv.
function op(args: string[]): string {
  try {
    return execFileSync("op", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    fail(`op ${args.slice(0, 3).join(" ")} failed: ${(err.stderr || err.message).trim()}`);
  }
}

function token(ref: string): string {
  if (process.env.VERCEL_TOKEN) return process.env.VERCEL_TOKEN;
  return op(["read", "--no-newline", ref]);
}

function readEnvironment(id: string): Secret[] {
  const list = JSON.parse(op(["environment", "secret", "list", id, "--reveal", "--format", "json"])) as Secret[];
  return pushable(list.map(({ name, value }) => ({ name, value })));
}

async function api<T>(tok: string, method: string, path: string, teamId: string, body?: unknown): Promise<T> {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${API}${path}${sep}teamId=${teamId}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    // Error bodies describe the request, not the value, but trim them anyway.
    throw new Error(`${method} ${path.split("?")[0]}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

function describe(a: Action): string {
  const pad = (s: string) => s.padEnd(10);
  if (a.kind === "extra") return `  ${pad("only in Vercel")} ${a.key} (${a.targets.join(", ")}), left alone`;
  if (a.kind === "add") return `  ${pad("add")} ${a.key} (${a.targets.join(", ")}, ${a.type})`;
  const extra = a.alsoAffects.length ? `; also applies to ${a.alsoAffects.join(", ")}` : "";
  const reason = a.reason ? ` - ${a.reason}` : "";
  return `  ${pad(a.kind)} ${a.key} (${a.targets.join(", ")})${reason}${extra}`;
}

async function apply(tok: string, cfg: Config, a: Action): Promise<void> {
  const base = `/v10/projects/${cfg.projectId}/env`;
  if (a.kind === "add") {
    await api(tok, "POST", base, cfg.teamId, {
      key: a.key,
      value: a.value,
      type: a.type,
      target: a.targets,
      comment: a.comment,
    });
  } else if (a.kind === "update") {
    await api(tok, "PATCH", `/v9/projects/${cfg.projectId}/env/${a.id}`, cfg.teamId, {
      value: a.value,
      comment: a.comment,
    });
  } else if (a.kind === "recreate") {
    await api(tok, "DELETE", `/v9/projects/${cfg.projectId}/env/${a.id}`, cfg.teamId);
    try {
      await api(tok, "POST", base, cfg.teamId, {
        key: a.key,
        value: a.value,
        type: a.type,
        target: a.targets,
        comment: a.comment,
      });
    } catch (e) {
      throw new Error(`${a.key} was deleted but not re-created; re-run to add it back. ${(e as Error).message}`);
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const doApply = args.includes("--apply");
  const unknownFlags = args.filter((x) => x.startsWith("-") && x !== "--apply");
  if (unknownFlags.length) fail(`unknown flag ${unknownFlags.join(" ")}`);
  const cfg = readConfig();
  const configured = Object.keys(cfg.environments) as Target[];
  const picked = args.filter((x) => !x.startsWith("-")) as Target[];
  for (const t of picked) if (!configured.includes(t)) fail(`target "${t}" is not in vercel-env.json`);
  const targets = picked.length ? picked : configured;
  if (!targets.length) fail("no environments in vercel-env.json");

  const desired = new Map<Target, Secret[]>();
  for (const t of targets) desired.set(t, readEnvironment(cfg.environments[t]!));
  const tok = token(cfg.token);
  const { envs } = await api<{ envs: VercelVar[] }>(tok, "GET", `/v10/projects/${cfg.projectId}/env`, cfg.teamId);

  let actions: Action[];
  try {
    actions = plan(desired, envs);
  } catch (e) {
    fail((e as Error).message);
  }
  for (const t of targets) console.log(`${t} <- 1Password Environment ${cfg.environments[t]}`);
  for (const a of actions) console.log(describe(a));

  const writes = actions.filter((a) => a.kind === "add" || a.kind === "update" || a.kind === "recreate");
  if (!writes.length) return console.log("Vercel already matches 1Password.");
  if (!doApply) return console.log(`\nDry run: ${writes.length} change(s). Re-run with --apply to write them.`);

  for (const a of writes) {
    await apply(tok, cfg, a);
    console.log(`  ${"done".padEnd(10)} ${a.key}`);
  }

  const touched = new Set(writes.flatMap((a) => a.targets));
  console.log("\nVercel applies env changes on the next deploy.");
  if (touched.has("production")) {
    const { deployments } = await api<{ deployments: { url: string }[] }>(
      tok,
      "GET",
      `/v6/deployments?projectId=${cfg.projectId}&target=production&state=READY&limit=1`,
      cfg.teamId,
    );
    if (deployments[0]) console.log(`Redeploy production: vercel redeploy https://${deployments[0].url}`);
  }
  if (touched.has("preview")) console.log("Preview deployments pick it up on their next push.");
}

main().catch((e: Error) => fail(e.message));
