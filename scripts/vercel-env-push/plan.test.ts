import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprint, plan, pushable, typeFor, type Secret, type Target, type VercelVar } from "./plan.ts";

const prod = (secrets: Secret[]) => new Map<Target, Secret[]>([["production", secrets]]);
const v = (over: Partial<VercelVar> & Pick<VercelVar, "id" | "key">): VercelVar => ({
  type: "sensitive",
  target: ["production"],
  comment: null,
  gitBranch: null,
  ...over,
});
const kinds = (actions: ReturnType<typeof plan>) => actions.map((a) => `${a.kind}:${a.key}`);

test("fingerprint is stable, keyed by name, and never contains the value", () => {
  assert.equal(fingerprint("A", "secret"), fingerprint("A", "secret"));
  assert.notEqual(fingerprint("A", "secret"), fingerprint("B", "secret"));
  assert.notEqual(fingerprint("A", "secret"), fingerprint("A", "secret2"));
  assert.ok(!fingerprint("A", "secret").includes("secret"));
  assert.match(fingerprint("A", "x"), /^1password:sha256:[0-9a-f]{16}$/);
});

test("pushable drops *_LINK entries and rejects empty values", () => {
  assert.deepEqual(
    pushable([
      { name: "KEY", value: "v" },
      { name: "KEY_LINK", value: "https://example.com" },
    ]).map((s) => s.name),
    ["KEY"],
  );
  assert.throws(() => pushable([{ name: "KEY", value: "" }]), /empty values in 1Password: KEY/);
});

test("typeFor uses sensitive except where development is a target", () => {
  assert.equal(typeFor(["production"]), "sensitive");
  assert.equal(typeFor(["preview", "production"]), "sensitive");
  assert.equal(typeFor(["development"]), "encrypted");
});

test("adds missing vars as sensitive with a fingerprint", () => {
  const [a] = plan(prod([{ name: "NEW", value: "x" }]), []);
  assert.deepEqual(a, {
    kind: "add",
    key: "NEW",
    value: "x",
    type: "sensitive",
    targets: ["production"],
    comment: fingerprint("NEW", "x"),
  });
});

test("unchanged when the fingerprint and type match", () => {
  const actions = plan(prod([{ name: "K", value: "x" }]), [v({ id: "1", key: "K", comment: fingerprint("K", "x") })]);
  assert.deepEqual(kinds(actions), ["unchanged:K"]);
});

test("updates when the value changed or no fingerprint exists yet", () => {
  const changed = plan(prod([{ name: "K", value: "new" }]), [
    v({ id: "1", key: "K", comment: fingerprint("K", "old") }),
  ]);
  assert.equal(changed[0].kind, "update");
  assert.equal(changed[0].kind === "update" && changed[0].reason, "value changed");
  const first = plan(prod([{ name: "K", value: "x" }]), [v({ id: "1", key: "K", comment: "set by hand" })]);
  assert.equal(first[0].kind === "update" && first[0].reason, "no fingerprint yet");
});

test("recreates a var whose type is not sensitive, keeping its targets", () => {
  const [a] = plan(prod([{ name: "K", value: "x" }]), [
    v({ id: "1", key: "K", type: "encrypted", target: ["preview", "production"], comment: fingerprint("K", "x") }),
  ]);
  assert.equal(a.kind, "recreate");
  assert.ok(a.kind === "recreate");
  assert.deepEqual(a.targets, ["preview", "production"]);
  assert.deepEqual(a.alsoAffects, ["preview"]);
  assert.equal(a.reason, "type encrypted -> sensitive");
});

test("reports targets a shared var also covers", () => {
  const [a] = plan(prod([{ name: "DATABASE_URL", value: "x" }]), [
    v({ id: "1", key: "DATABASE_URL", target: ["preview", "production"] }),
  ]);
  assert.ok(a.kind === "update");
  assert.deepEqual(a.alsoAffects, ["preview"]);
});

test("ignores branch-scoped vars, which integrations own", () => {
  const actions = plan(prod([{ name: "DATABASE_URL", value: "x" }]), [
    v({ id: "b", key: "DATABASE_URL", target: ["preview"], gitBranch: "feature" }),
    v({ id: "1", key: "DATABASE_URL", comment: fingerprint("DATABASE_URL", "x") }),
  ]);
  assert.deepEqual(kinds(actions), ["unchanged:DATABASE_URL"]);
});

test("lists vars only in Vercel for configured targets, never other targets", () => {
  const actions = plan(prod([]), [
    v({ id: "1", key: "OLD" }),
    v({ id: "2", key: "DEV_ONLY", target: ["development"], type: "encrypted" }),
  ]);
  assert.deepEqual(actions, [{ kind: "extra", key: "OLD", targets: ["production"] }]);
});

test("one var covering two configured targets with the same value is one action", () => {
  const desired = new Map<Target, Secret[]>([
    ["production", [{ name: "K", value: "x" }]],
    ["preview", [{ name: "K", value: "x" }]],
  ]);
  const actions = plan(desired, [v({ id: "1", key: "K", target: ["preview", "production"] })]);
  assert.deepEqual(kinds(actions), ["update:K"]);
  assert.ok(actions[0].kind === "update");
  assert.deepEqual(actions[0].alsoAffects, []);
});

test("refuses one var covering two configured targets with different values", () => {
  const desired = new Map<Target, Secret[]>([
    ["production", [{ name: "K", value: "a" }]],
    ["preview", [{ name: "K", value: "b" }]],
  ]);
  assert.throws(
    () => plan(desired, [v({ id: "1", key: "K", target: ["preview", "production"] })]),
    /split it per target/,
  );
});

test("refuses when two vars cover the same key and target", () => {
  assert.throws(
    () => plan(prod([{ name: "K", value: "x" }]), [v({ id: "1", key: "K" }), v({ id: "2", key: "K" })]),
    /2 Vercel vars cover production/,
  );
});

test("orders destructive changes first, then updates, adds, unchanged, extras", () => {
  const actions = plan(
    prod([
      { name: "A_ADD", value: "x" },
      { name: "B_SAME", value: "x" },
      { name: "C_UPD", value: "x" },
      { name: "D_RECREATE", value: "x" },
    ]),
    [
      v({ id: "1", key: "B_SAME", comment: fingerprint("B_SAME", "x") }),
      v({ id: "2", key: "C_UPD" }),
      v({ id: "3", key: "D_RECREATE", type: "plain" }),
      v({ id: "4", key: "E_EXTRA" }),
    ],
  );
  assert.deepEqual(kinds(actions), [
    "recreate:D_RECREATE",
    "update:C_UPD",
    "add:A_ADD",
    "unchanged:B_SAME",
    "extra:E_EXTRA",
  ]);
});
