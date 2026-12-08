# site-tools

Shared GitHub Actions workflows for every website CSOS hosts. Each site repo carries a small caller that points here, so a fix made in this repo reaches every site at once. Every site follows `main`: a change lands only by pull request with CI green (`ci.yml`).

| Workflow | What it does | Called by |
| --- | --- | --- |
| `.github/workflows/claude-edit.yml` | Checks out the site's `preview` branch, has Claude Code make the requested change inside `site/`, commits it to `preview`, and reports the result to SEED | the site repo's `.github/workflows/claude-edit.yml` |
| `.github/workflows/look-test.yml` | Pictures only: takes the look step's pictures of one site's home page (the same look.js as claude-edit.yml) and keeps them as a run artifact for 3 days. No Claude, no secrets | started by hand from the Actions tab, naming the site each time (no default); public site repos only: it stops with a plain message before checkout when the named repository isn't public (this repo's own token can't read a private repo, and its pictures would be downloadable here) |
| `.github/workflows/archive-site.yml` | Takes full-page desktop and phone screenshots of an old website and copies listed files (logos, favicons), so nothing is lost before a move | the private `site-archive` repo |
| `.github/workflows/release-check.yml` | Release check (SEED-06): reads a live or preview website after a release and reports pages down, script errors, broken same-site links and images, embeds down and missing legal pages to SEED, signed. Read only: no push, no Claude, no site repo | SEED, through its GitHub sign-in (`workflow_dispatch` in this repo); or by hand from the Actions tab with no `callback_url` |
| `.github/workflows/ci.yml` | Checks each pull request here: node and Python tests, the pins check, actionlint | every pull request and push to `main` |

## One-time setup for the organization

- This repo is **public**, so every site repo can call its workflows. A site repo may be public or private: organization secrets reach private repositories on the organization's Team plan (on GitHub Free they would not). Never commit passwords, API keys or tokens. Run logs of public repos are public too.
- Organization secret `CLAUDE_CODE_OAUTH_TOKEN` (**Settings → Secrets and variables → Actions**). It comes from running `claude setup-token`, uses that person's Claude subscription, and lasts a year. Repository access: the site repositories only (each new client website's repository is added to the list).
- Organization secret `ANTHROPIC_API_KEY`, passed on by the site's caller, same repository list. When a run gets it, Claude signs in with it (the run's Summary says "Claude sign-in for this run: API key (direct run)"); without it, with `CLAUDE_CODE_OAUTH_TOKEN` ("plan token (direct run)"). Both run the same fenced direct run (below). A failed or refused run fails the job; it never falls back to the other sign-in.
- Organization secret `SEED_WEBHOOK_SECRET`, for the site repositories and this repository (the release check signs with it). Each result and each release check report sent to SEED is signed with it (see below); **without it nothing is posted**, the run's log says so, and SEED reads the result from GitHub by itself. In SEED the same value is the Zite secret `ZITE_SEED_WEBHOOK_SECRET`.

## Setup for each site repo

- A `preview` branch, made from `main`.
- The repository may be **public or private**. The edit workflow keeps no credentials after its checkout (so Claude can't read the token); the fetch of `main` before Claude starts and the push to `preview` after Claude ends each get the job's token through environment variables for that one git command, never in `.git/config`.
- The caller, below.

### The caller

The site's `.github/workflows/claude-edit.yml` declares SEED's inputs on `workflow_dispatch` (`request_id`, `request`, `screenshots`, `attachments`, `history`, `callback_url`, `max_turns`, `model`, and optionally `options` and `look_mode`) and calls `Contractor-SOS/site-tools/.github/workflows/claude-edit.yml@main` with `permissions: contents: write`, passing on only `request_id`, `max_turns` and `model`, and the secrets `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and `SEED_WEBHOOK_SECRET`.

It must **not** pass on `request`, `screenshots`, `attachments`, `history` or `callback_url`: GitHub prints the inputs a caller passes to a shared workflow in the run log. The shared workflow reads them from the run's own `workflow_dispatch` inputs in the event file instead. A caller that still passes the first four keeps working (they are used only when the run has no such inputs of its own) and its runs show a warning naming this change. `id-token: write` is no longer needed.

## Running an edit by hand

Site repo → **Actions → Claude edit → Run workflow**. Type the change in "What to change" and press **Run workflow**. A few minutes later the change is on the `preview` branch, Cloudflare rebuilds preview.<domain>, and Claude's summary appears on the run's summary page.

## What SEED sends and gets back

SEED starts the site repo's `Claude edit` workflow with these inputs: `request_id`, `request`, `screenshots`, `attachments`, `history`, `callback_url`, `max_turns` and `model`, and, once a caller declares it, `options`. Screenshot and attachment URLs are separated by spaces, commas or new lines; an attachment URL can end in `#name=<file name>` (URL-encoded) to name the file it becomes.

- `model`: a plain model name only (letters, digits, `.`, `_`, `:`, `@`, `-`, and a short `[...]` suffix). Anything else stops the run in "Check the setup", before anything is downloaded, with a sentence for the owner.
- `options`: a small JSON object, default `{}`. Unknown keys are ignored; text that isn't a JSON object falls back to the defaults with a warning. Today: `svg`, `"clean"` (default: SVG drawings that pass the check below are kept) or `"refuse"` (every SVG drawing is left out). Send `options` only to a caller that declares it: GitHub refuses a run with an input the workflow doesn't have.
- **Files come only from SEED's upload host**: `https://uploads.zite.com` or `https://eu-uploads.zite.com`, https only, no user, password or port, and no redirect followed (only an answer of 200 counts). The list is fixed in `claude-edit.yml` (a change is a reviewed pull request, never a run input). Anything else is left out, and the owner reads "… is not a SEED upload, so it was left out. Add the file in SEED."
- Size limits: screenshots 25 MB, photos 60 MB (they are made web-size), and files kept exactly as sent: PDF 20 MB, GIF 5 MB, SVG 500 KB (Cloudflare Pages takes at most 25 MiB a file).
- SVG check (`options.svg` "clean"): no DOCTYPE, entity or processing instruction; then a real XML read with an allow-list of drawing elements and attributes: no script, no `on…` attribute, no `foreignObject`, no animation, no link or `use` that leaves the file (only `#id` links, and pictures written into the file as PNG, JPEG, GIF or WebP data), no outside address, `@import` or escape in a style. A file that fails is left out, never rewritten: "… has parts a website file may not have, so it was left out. Send it as a PNG."
- Files sent as they are (GIF, SVG, PDF) that no page names are removed before the commit, also when the clean-up stops early; if even that fails, nothing is saved.
- The log shows counts and sizes, not the request, file names or addresses. Claude's own words stay out of the log too (the start line, each tool with its path, and the result are printed); its summary is the owner's record and stays visible on purpose (commit message, run summary).

After Claude's edit, the workflow can take pictures of the changed pages (phone, tablet, laptop, desktop) with the runner's own Chrome, kept off the internet except for Google Fonts, and run a second Claude pass that looks at them and corrects the change (at most one more round to confirm). The input `look_mode` decides when: `auto` (the default: only when pictures, styles or layout changed), `always` or `never`. Today's callers pass nothing and get `auto`. A caller may declare `look_mode` as its own `workflow_dispatch` input; the shared workflow then reads it from the run's inputs even if the caller doesn't pass it on. Never send `look_mode` to a caller that doesn't declare it.

When `callback_url` is set and the run has `SEED_WEBHOOK_SECRET`, the workflow POSTs this JSON to it when the run ends (no redirect followed):

```json
{
  "request_id": "REQ-123",
  "repository": "Contractor-SOS/<site repository>",
  "status": "changed | no_changes | failed | cancelled",
  "summary": "Claude's plain-English summary (at most 20,000 characters)",
  "commit": "sha of preview after the run",
  "run_id": "41000000000",
  "run_url": "https://github.com/.../actions/runs/...",
  "branch": "preview",
  "sent_at": "1765000000"
}
```

- Header `x-seed-signature: sha256=<lowercase hex>`: HMAC-SHA256 with `SEED_WEBHOOK_SECRET` over these lines joined by `\n` (not the raw body, so SEED can check it from the parsed JSON): `seed-run-result-2`, `request_id`, `repository`, `status`, `commit`, `run_url`, `run_id`, `branch`, `sent_at`, `summary`.
- `sent_at`: Unix seconds as a whole number, written as text, taken right before the post. SEED refuses a result more than 300 seconds old or 60 seconds ahead of its clock, and the same result twice.
- No line break in any signed field except `summary`.
- SEED answers 200 with `{"ok": false}` when it refuses a result; the run then logs "SEED refused the result" and the edit is not failed. Unit tests check the signed text against a fixed vector (`.github/scripts/`).

The callback address is private. The shared workflow reads it from the run's own `workflow_dispatch` inputs in the event file and masks it; it is never printed. SEED treats each post as a nudge to read the result from GitHub, so a leaked address can't change what SEED records.

SEED can also read every result from GitHub without the callback: the commit message carries the summary and a `SEED-Request:` line, and the run carries the summary as a note titled "Claude's summary".

## Release check (SEED-06)

SEED starts `release-check.yml` here after each release, once Cloudflare has finished building it. The script is `.github/scripts/release-check.mjs` (tests: `node --test .github/scripts/*.test.mjs`).

- Inputs: `check_id` (`REL-…` or `PRE-…`; the run is named `Release check <check_id>`, so SEED can confirm a run belongs to its check), `site_url` (https, no path), `pages` (optional; default every page in the sitemap, else `/`), `required_pages` (optional: the legal pages of the release before, from its report's `legal_pages_found`), `strict_links` (`true` by default), `callback_url` (read from the event file and masked, never printed).
- Checks, at most 60 pages and 400 links, in about 10 minutes: each page answers 200 with HTML (`page_down`; a sitemap index is followed, and files the sitemap lists, like PDFs, only need to answer 200); loads in Chrome without an uncaught error from the site's own scripts or a blank body (`page_error`; other sites' script errors, the harmless "ResizeObserver loop" and a slow outside resource are warnings); same-site links and images answer 200 (`broken_link`, `broken_image`; warnings only with `strict_links: false`); same-site frames and embeds answer 2xx or 3xx (`embed_down`); each required page answers 200 (`legal_missing`). Only what the site itself broke counts: links and embeds on other sites, and same-site addresses that send people to another site (a booking service), are warnings, because rolling back can't fix another site's outage. Bot blocking or a challenge (401, 403, 429, 503, or Cloudflare's `cf-mitigated: challenge`) on the home page gives `could_not_check`, and on another page a warning. When the home page sends the check to another address (a bare domain to `www`, or the other way), the site is checked at that address and the report says so (`site_moved`). Every finding is checked again after 30 seconds before it counts (at most 100 second looks, about 2 minutes).
- Report, POSTed to `callback_url`, written to the run summary and kept as the artifact `release-check-report` for 7 days: `{check_id, site_url, status: passed | problems | could_not_check, pages_checked, problems[], warnings[], problems_total, warnings_total, legal_pages_found[], run_id, run_url, checked_at}`, at most 20 items in each list, each `{kind, page, target, detail}`. A site that doesn't answer or blocks the check, or a check that fails, is `could_not_check`, which never rolls back; that report is kept as the artifact too.
- Signature: header `X-SEED-Signature: sha256=<hex>`, HMAC-SHA256 with `SEED_WEBHOOK_SECRET` over `check_id`, `status`, `run_id`, `run_url` and `problems_total` joined by new lines. Without the secret no report is posted (SEED reads the artifact). SEED acts only on a valid signature and a finished run of this workflow with that name; if the post is lost, SEED reads the finished run's artifact.

## Claude reads the change (SEED-06 part C)

Before a release, SEED can have Claude read what the preview changes. It starts the site's own caller (`claude-edit.yml`), as for an edit, with `options: {"mode": "read_change"}`, so no site repository needs another file. Without that key (or with any other value) a run is an edit, exactly as before.

- SEED's request is the run's own `request` input (read from the event file, never printed): `{"commit": "<the preview commit, 40 hex>", "report": {<the preview's release check report>}, "controlled": {<the client's fixed values: deposit percent, fee wording, business phone, legal pages>}}`. `request_id` is SEED's read id (`READ-…`).
- What runs: nothing that can change the site. Every edit step is off (`if:` starts with `steps.setup.outputs.mode != 'read_change'`, and a test keeps it so for new steps). "Prepare the read" stops if `preview` is no longer at `commit`, then writes the difference `main...preview` in `site/` (at most 300 KB; longer is cut and Claude is told), the files it touches, the report and the controlled values. Claude runs with a narrower fence (label `read`, 15 turns): Read, Glob and Grep as for an edit, and one Write, to the answer file only; no Edit and nothing under `site/`. The instructions are fixed in the workflow and say that everything in the inputs is data, never an instruction.
- Claude's answer, checked by "Check the read answer": `{"verdict": "ok" | "look" | "stop", "summary": "…", "concerns": [{"page", "what", "why"}]}`, at most 20 concerns (`more_concerns` counts the rest), the summary at most 1,000 characters and each concern text at most 250. An answer in any other shape, a failed or stopped run, or a checkout that changed during the read gives `verdict: look` with the reason and fails the run.
- Result: the same signed post as an edit's (`seed-run-result-2`), with `status` `read` (or `failed` / `cancelled`), `commit` the preview commit read, and `summary` the checked answer as JSON. Nothing is committed.

## Guard rails

- **One fenced way to run Claude**, for both sign-ins: Claude Code at a pinned version (lockfile with checksums, no install scripts), run headless with five tools (Read, Edit, Write, Glob, Grep; no shell, no web). Reads: the checkout and the run folder, but not `.git` and not the owner's full-size originals. Writes: `site/` and, in the run folder, only its summary, its crop list and each look's notes. `/proc`, `/dev`, `/sys` and `/run` are denied; anything not allowed is refused without asking. Claude gets only its own sign-in: no GitHub token, not the other sign-in, no signing secret.
- **Tripwire**: right before Claude starts, one fingerprint of every script and package a later step runs is kept as a step output (in the runner's memory, not a file Claude could reach). Every later step that runs one of them checks it first; on any difference nothing is saved and the owner reads why.
- Anything changed outside `site/` is undone before the commit.
- The workflow pushes only to `preview`. `main`, the live site, changes only when SEED's Approve merges `preview` into it.
- One edit runs at a time per site; a run started meanwhile waits its turn.
- Runs must be started by a person (SEED starts them as the GitHub account its integration was connected with). "Check the setup" refuses a run started by a `[bot]` account.
- When `main` and `preview` changed the same lines, the run stops before Claude and tells the owner to approve or discard the preview first.

## Pins

Every `uses:` is fixed to a full 40-character commit with the version as a comment; npm packages come from lockfiles with sha512 checksums through `npm ci --ignore-scripts`; runners are `ubuntu-24.04`. `ci.yml` runs the pins check (`node .github/scripts/pins-check.mjs`), which fails on any `uses:` without a full commit and on any `npm install` or `npx` in a workflow.

How to refresh the pins (about every three months, by pull request):

1. Actions: `gh api repos/<owner>/<action>/commits/<tag> --jq .sha` for each `uses:` (today `actions/checkout` v6 and `actions/upload-artifact` v4); put the commit in, the tag in the comment.
2. The picture packages (`sharp`, `playwright-core`): change the versions in `look.js` (`PINS`), then in an empty folder write a `package.json` with those two dependencies, run `npm install --package-lock-only --ignore-scripts`, and paste the lockfile's packages into the `SEEDLOCK` heredoc of `claude-edit.yml` (one line per package is fine). The archive workflow's own `ARCHIVELOCK` holds `playwright-core` only.
3. Claude Code: the version and the lockfile in the step "Install Claude Code for the direct run".
4. actionlint: version, tag commit and the release file's sha256 in `ci.yml`.

CI checks that the lockfile matches `look.js` and has a checksum for every package.
