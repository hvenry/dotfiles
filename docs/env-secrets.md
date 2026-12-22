# Env secrets

Project secrets live in 1Password Environments and reach apps through a mounted `.env` pipe or `op run`, never as plaintext files on disk.

## Why

Plaintext `.env` files sit unencrypted in every clone, get copied into build output (`.next/standalone/.env`), backups and agent context, and are one bad `.gitignore` away from a commit.
With 1Password as the source of truth, secrets unlock with Touch ID and a new machine needs no copied files.

## How it works

1. Each deployable and stage is one Environment, named `<project>[-<service>]-<stage>` (e.g. `portfolio-dev`, `brewbuds-api-prod`).
   An Environment is flat, one value per name, so stages that need different values for the same name get separate Environments with identical keys.
   Split by process, not by folder: an API and a web app each get their own, so the web process never holds the database password.
   Mobile apps get none, since everything in an app bundle is public.
2. Each credential has a non-concealed `<NAME>_LINK` entry holding the URL of the dashboard page that issues it (e.g. `CLERK_SECRET_KEY_LINK`), so a rotation starts in the right app and instance, copyable from 1Password.
3. The `-dev` Environment is mounted in the 1Password app (Destinations > Local .env file) at the repo's `.env` path.
   1Password puts a named pipe there (`prw-------`, 0 bytes) and writes the values when a process opens it, so Next.js, Prisma and dotenv read it with no wrapper.
4. The `-prod` Environment is never mounted.
   One-off production tasks name it explicitly: `op run --environment <id> -- <cmd>` loads it into that process only.
5. Migrating an existing `.env`: `op environment create <name>`, then pipe each value as `{"value": "...", "concealed": true}` to `op environment secret create <KEY> - --environment <id>`, read every secret back with `op environment secret get <KEY> --environment <id> --reveal --format json` and compare hashes, and delete the file only after the app runs from the mount.

### Pushing to Vercel

1Password is where values are edited; `vercel-env-push` (a zsh function running `scripts/vercel-env-push/`) copies them to Vercel so the dashboard is never edited by hand.

1. The repo commits `vercel-env.json`: the Vercel `projectId` and `teamId`, `token` (an `op://` reference to that project's Vercel token), and a map from Vercel target (`production`, `preview`, `development`) to 1Password Environment id. None of these are secret.
2. `vercel-env-push` (dry run) reads each mapped Environment, skips `*_LINK` entries, lists the project's vars, and prints per key: add, update, recreate, unchanged, or only in Vercel. Names only, never values.
3. `vercel-env-push --apply` writes the changes as Sensitive (Encrypted for `development`, which cannot be Sensitive), then prints the `vercel redeploy` command for the latest production deployment. It never redeploys and never deletes a var that exists only in Vercel.
4. `vercel-env-push production` limits the run to one target.

### CLI tokens

CLIs that would otherwise store a login token in `~/.config` get a zsh wrapper in `shared/zsh/.zshrc` that reads an API key from 1Password on each call.

- `neonctl` and `neon` read `op://Dev/neon-api-key/credential` into `NEON_API_KEY`; there is no `~/.config/neonctl/credentials.json`.
- The wrapper fails if 1Password is locked rather than falling back to browser login, which would write the token file again.
- `vercel-env-push` uses one Vercel token per project, named `vercel-env-push-<project>` both in Vercel and as an API Credential item in `Dev`, read through the config's `token` reference (or `$VERCEL_TOKEN` when set, e.g. in CI). One name in both places makes the token easy to find when revoking it.
- Personal CLI keys stay as vault items in `Dev`, because they belong to the machine user, not to a project.

## Tech

- 1Password Environments (local `.env` destination) and CLI (`op environment`, `op run --environment`).
- Vercel REST API (`/v10/projects/{id}/env`), from Node with native TypeScript type stripping and no dependencies.
- Desktop app integration (Settings > Developer > Integrate with 1Password CLI), so no session token is stored on disk.

## Key files

- `macos/bootstrap/Brewfile` - installs `1password` and `1password-cli`
- `shared/zsh/.zshrc` - `neonctl`/`neon` wrapper that injects `NEON_API_KEY` from 1Password, and the `vercel-env-push` function
- `scripts/vercel-env-push/plan.ts` - pure diff of 1Password values against Vercel vars, unit-tested in `plan.test.ts`
- `scripts/vercel-env-push/vercel-env-push.ts` - CLI: reads `vercel-env.json`, calls `op` and the Vercel API

## Decisions and gotchas

- Environments over vault items plus committed `op://` reference files: the mount needs no script wrappers, and a project's values and dashboard links sit in one place.
- Never mount a `-prod` Environment: every dev server and migration would hit production until switched back.
- `op run --environment` needs its own approval prompt, separate from `op` vault access; it times out if nobody approves.
- `<NAME>_LINK` entries load into the app's environment too; harmless, and `vercel-env-push` skips them.
- Sensitive values cannot be read back, so `vercel-env-push` stores a fingerprint in each var's comment (`1password:sha256:` and the first 16 hex of SHA-256 over `KEY=value`) and compares that. A var without one is updated once; a comment written by hand on a managed var is overwritten.
- A Vercel var can cover several targets: `vercel-env-push` keeps its targets, says which unmapped ones it also changes, and refuses if two mapped Environments want different values for it. Split it first by PATCHing the var's `target` down to one stage (`/v9/projects/{id}/env/{envId}`); the value and type are kept, and the next push adds the other stage. Branch-scoped vars (`gitBranch`, e.g. the Neon integration's preview branches) are ignored.
- PATCH cannot change a var's type, so turning a var Sensitive deletes and re-creates it; if the create fails, re-running adds it back from 1Password.
- Secret values never go in command arguments, which are visible in `ps` and shell history: pipe JSON on stdin.
- Never `op inject -o .env`: it renders a plaintext file again.
- Editing a vault item with piped JSON replaces the whole item, so a partial template deletes every field it leaves out: get the full JSON, change it, pipe it all back.
- Public build-time values (`NEXT_PUBLIC_*`, `EXPO_PUBLIC_*`) ship inside the app bundle; a real secret must never use those prefixes.
- `vercel env pull` returns `[SENSITIVE]` placeholders for Sensitive variables, so the `-prod` Environment is the only readable copy; take lost values from the provider (Clerk, Neon).
- `vercel link` silently writes a plaintext `.env.local`, which Next.js loads over `.env`, and appends `.env*` to `.gitignore`; delete the file and revert the line.
- Local dev gets its own database branch and credentials (see `docs/database.md` in each repo), never production's.
- Prefer a named API key over a CLI's OAuth login: it can be revoked on its own (Neon console > Account > API keys, name `neonctl-1password-<host>`) and stored once in 1Password.
- Create a key only after `op` is unlocked: if the store step times out after the provider returned the key, the value is lost and the key must be revoked.
- Deployed environments keep their own secrets in Vercel or Railway env vars; CI that needs the vault uses a 1Password service account token, not a personal sign-in.

## Related

- [macOS setup](macos-setup.md)
