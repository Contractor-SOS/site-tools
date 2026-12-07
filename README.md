# site-tools

Shared GitHub Actions workflows for every website CSOS hosts. Each site repo carries a small caller that points here, so a fix made in this repo reaches every site at once.

| Workflow | What it does | Called by |
| --- | --- | --- |
| `.github/workflows/claude-edit.yml` | Checks out the site's `preview` branch, has Claude Code make the requested change inside `site/`, commits it to `preview`, and reports the result to SEED | the site repo's `.github/workflows/claude-edit.yml` |
| `.github/workflows/look-test.yml` | Pictures only: takes the look step's pictures of one site's home page (the same look.js as claude-edit.yml) and keeps them as a run artifact for 3 days. No Claude, no secrets | started by hand from the Actions tab, naming the site each time (no default); public site repos only: it stops with a plain message before checkout when the named repository isn't public (this repo's own token can't read a private repo, and its pictures would be downloadable here) |
| `.github/workflows/archive-site.yml` | Takes full-page desktop and phone screenshots of an old website and copies listed files (logos, favicons), so nothing is lost before a move | the private `site-archive` repo |

## One-time setup for the organization

- This repo is **public**, so every site repo can call its workflows. A site repo may be public or private: organization secrets reach private repositories on the organization's Team plan (on GitHub Free they would not). Never commit passwords, API keys or tokens. Run logs of public repos are public too.
- Organization secret `CLAUDE_CODE_OAUTH_TOKEN` (**Settings → Secrets and variables → Actions**, repository access: all repositories). It comes from running `claude setup-token`, uses that person's Claude subscription, and lasts a year.
- Optional organization secret `ANTHROPIC_API_KEY`, passed on by the site's caller. When a run gets it, Claude Code runs directly (`claude -p`, `@anthropic-ai/claude-code` pinned at 2.1.332, the same prompt, tools and turn limit) instead of through the Claude GitHub Action, and the run's Summary says "Claude sign-in for this run: API key (direct run)". A failed or refused direct run fails the job; it never falls back to `CLAUDE_CODE_OAUTH_TOKEN`. Without the key, the Action runs with `CLAUDE_CODE_OAUTH_TOKEN` as before ("... plan token").
- Optional organization secret `SEED_WEBHOOK_SECRET`: when set, each result sent to SEED carries an `X-SEED-Signature` header (see below). Add the same value to SEED as the Zite secret `ZITE_SEED_WEBHOOK_SECRET` and SEED rejects results without a valid signature.
- The Claude GitHub App is installed on the organization for all repositories.

## Setup for each site repo

- A `preview` branch, made from `main`.
- The repository may be **public or private**. The edit workflow keeps no credentials after its checkout (so Claude can't read the token); the fetch of `main` before Claude starts and the push to `preview` after Claude ends each get the job's token through environment variables for that one git command, never in `.git/config`.

## Running an edit by hand

Site repo → **Actions → Claude edit → Run workflow**. Type the change in "What to change" and press **Run workflow**. A few minutes later the change is on the `preview` branch, Cloudflare rebuilds preview.<domain>, and Claude's summary appears on the run's summary page.

## What SEED sends and gets back

SEED starts the site repo's `Claude edit` workflow with these inputs: `request_id`, `request`, `screenshots`, `attachments`, `history`, `callback_url`, `max_turns` and `model`. Screenshot and attachment URLs are separated by spaces, commas or new lines; an attachment URL can end in `#name=<file name>` (URL-encoded) to name the file it becomes.

After Claude's edit, the workflow can take pictures of the changed pages (phone, tablet, laptop, desktop) with the runner's own Chrome, kept off the internet except for Google Fonts, and run a second Claude pass that looks at them and corrects the change (at most one more round to confirm). The input `look_mode` decides when: `auto` (the default: only when pictures, styles or layout changed), `always` or `never`. Today's callers pass nothing and get `auto`. A caller may declare `look_mode` as its own `workflow_dispatch` input; the shared workflow then reads it from the run's inputs even if the caller doesn't pass it on. Never send `look_mode` to a caller that doesn't declare it: GitHub refuses a run with an input the workflow doesn't have.

When `callback_url` is set, the workflow POSTs this JSON to it when the run ends:

```json
{
  "request_id": "REQ-123",
  "repository": "Contractor-SOS/cce-website",
  "status": "changed | no_changes | failed | cancelled",
  "summary": "Claude's plain-English summary",
  "commit": "sha of preview after the run",
  "run_id": "41000000000",
  "run_url": "https://github.com/.../actions/runs/...",
  "branch": "preview"
}
```

The callback address is private. GitHub prints the inputs a caller passes to a shared workflow in the public log, so a site's caller must not pass `callback_url` along (the template's caller doesn't); the shared workflow reads it from the run's own `workflow_dispatch` inputs in the event file and masks it. SEED only sends its address to sites whose caller follows this, and it treats each post as a nudge to read the result from GitHub, so a leaked address can't change what SEED records. When the optional `SEED_WEBHOOK_SECRET` organization secret exists, the request also carries `X-SEED-Signature: sha256=<hex>`, an HMAC-SHA256 with that secret over `request_id`, `repository`, `status`, `commit`, `run_url` and `summary` joined by new lines (not the raw body, so SEED can check it from the parsed JSON).

SEED can also read every result from GitHub without the callback: the commit message carries the summary and a `SEED-Request:` line, and the run carries the summary as a note titled "Claude's summary".

## Guard rails

- Claude can only read, search and edit files. It has no shell or web access, and stops at the turn limit.
- Anything changed outside `site/` is undone before the commit.
- The workflow pushes only to `preview`. `main`, the live site, changes only when SEED's Approve merges `preview` into it.
- One edit runs at a time per site; a run started meanwhile waits its turn.
- Runs must be started by a person (SEED starts them as the GitHub account its integration was connected with). The Claude action refuses bot-started runs.
