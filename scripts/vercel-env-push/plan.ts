// Pure planning logic for vercel-env-push: decides what to write to Vercel so its
// env vars match 1Password Environments. No I/O here, so it is unit-tested directly.
import { createHash } from "node:crypto";

export type Target = "production" | "preview" | "development";
export type VarType = "sensitive" | "encrypted" | "plain" | "system" | "secret";

export interface Secret {
  name: string;
  value: string;
}

export interface VercelVar {
  id: string;
  key: string;
  type: VarType;
  target: Target[];
  gitBranch?: string | null;
  comment?: string | null;
}

export type Action =
  | { kind: "add"; key: string; value: string; type: VarType; targets: Target[]; comment: string }
  | {
      kind: "update" | "recreate" | "unchanged";
      id: string;
      key: string;
      value: string;
      type: VarType;
      targets: Target[];
      comment: string;
      // Targets the var also covers that no 1Password Environment is mapped to.
      alsoAffects: Target[];
      reason: string;
    }
  | { kind: "extra"; key: string; targets: Target[] };

export const LINK_SUFFIX = "_LINK";
const MARKER = "1password:sha256:";

// A fingerprint stored in the var's comment, because Sensitive values cannot be read back.
// Truncated SHA-256 of key and value: enough to detect a change, too short to be useful offline.
export function fingerprint(key: string, value: string): string {
  return MARKER + createHash("sha256").update(`${key}=${value}`).digest("hex").slice(0, 16);
}

// Vercel only allows Sensitive on production and preview.
export function typeFor(targets: Target[]): VarType {
  return targets.includes("development") ? "encrypted" : "sensitive";
}

// Secrets that should reach Vercel: everything except the dashboard *_LINK entries.
export function pushable(secrets: Secret[]): Secret[] {
  const out = secrets.filter((s) => !s.name.endsWith(LINK_SUFFIX));
  const empty = out.filter((s) => s.value === "").map((s) => s.name);
  if (empty.length) throw new Error(`empty values in 1Password: ${empty.join(", ")}`);
  return out;
}

export function plan(desired: Map<Target, Secret[]>, existing: VercelVar[]): Action[] {
  const configured = new Set(desired.keys());
  const shared = existing.filter((v) => !v.gitBranch); // branch-scoped vars belong to integrations
  const actions: Action[] = [];
  // var id -> the targets and values 1Password wants it to have
  const wanted = new Map<string, { v: VercelVar; values: Map<Target, string> }>();

  for (const [target, secrets] of desired) {
    for (const s of secrets) {
      const matches = shared.filter((v) => v.key === s.name && v.target.includes(target));
      if (matches.length > 1) {
        throw new Error(`${s.name}: ${matches.length} Vercel vars cover ${target}; merge them first`);
      }
      if (matches.length === 0) {
        actions.push({
          kind: "add",
          key: s.name,
          value: s.value,
          type: typeFor([target]),
          targets: [target],
          comment: fingerprint(s.name, s.value),
        });
        continue;
      }
      const v = matches[0];
      const entry = wanted.get(v.id) ?? { v, values: new Map() };
      entry.values.set(target, s.value);
      wanted.set(v.id, entry);
    }
  }

  for (const { v, values } of wanted.values()) {
    const distinct = new Set(values.values());
    if (distinct.size > 1) {
      throw new Error(
        `${v.key}: one Vercel var covers ${[...values.keys()].join(" and ")}, but 1Password has different values; split it per target first`,
      );
    }
    const value = [...distinct][0];
    const comment = fingerprint(v.key, value);
    const type = typeFor(v.target);
    const alsoAffects = v.target.filter((t) => !configured.has(t));
    const base = { id: v.id, key: v.key, value, type, targets: v.target, comment, alsoAffects };
    if (v.type !== type) {
      // PATCH does not change a var's type, so it is deleted and created again.
      actions.push({ ...base, kind: "recreate", reason: `type ${v.type} -> ${type}` });
    } else if (v.comment !== comment) {
      const reason = v.comment?.startsWith(MARKER) ? "value changed" : "no fingerprint yet";
      actions.push({ ...base, kind: "update", reason });
    } else {
      actions.push({ ...base, kind: "unchanged", reason: "" });
    }
  }

  const desiredKeys = (t: Target) => new Set((desired.get(t) ?? []).map((s) => s.name));
  for (const v of shared) {
    if (wanted.has(v.id)) continue;
    const targets = v.target.filter((t) => configured.has(t) && !desiredKeys(t).has(v.key));
    if (targets.length) actions.push({ kind: "extra", key: v.key, targets });
  }

  const order = { recreate: 0, update: 1, add: 2, unchanged: 3, extra: 4 };
  return actions.sort((a, b) => order[a.kind] - order[b.kind] || a.key.localeCompare(b.key));
}
