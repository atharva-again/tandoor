# Tandoor

Tandoor is a Telegram-first, general-purpose agent built on Pi Durable. This is
a fresh application; it does not run inside the Pi checkout.

## Repository Layout

- `apps/gateway` runs Telegram delivery, scheduling and worker orchestration.
- `apps/worker` runs the per-user Pi Durable runtime and tools.
- `apps/stt` and `apps/tts` are the Python speech services.
- `apps/marketing-site` is the Astro site.
- `packages/shared` contains shared TypeScript contracts and utilities.
- `packages/protocol` owns the gRPC schema, generated types and transport helpers.
- `packages/brand` provides shared assets and styles.
- `packages/voice` provides the Python HTTP and job helpers for both speech services.
- `docs/` contains design notes and research.

Apps consume packages, not other apps. Packages never import from apps. Use
`@tandoor/*` workspace imports across TypeScript project boundaries and relative
imports within a project. Declare runtime dependencies in the consuming project.

Run `pnpm install --frozen-lockfile` and `pnpm check` from the repository root.
`pnpm run build:gateway` and `pnpm run build:worker` generate the protocol and
compile each app and its dependencies into their own `dist/` directories.
`pnpm run dev` loads workspace sources directly. Build containers with the
repository root as the build context.

## Architecture

- One Tandoor gateway owns the Telegram bot token, authorization, Telegram UI,
  and routing.
- Agent workers run Pi Durable inside rootless Podman containers.
- Each worker belongs to one allowlisted Telegram user and handles that user's
  private chat with Tandoor.
- The gateway talks to workers using gRPC over host loopback ports. Workers are
  not exposed to the LAN. Each worker has a separate authentication token.
- Durable SQLite data and workspace files live in persistent, user-specific
  directories. A separate shared OpenAI OAuth credential store is mounted into
  each worker so all users use the subscription owner's account.
- Google account credentials use a separate per-user gog home.
- Only private messages from allowlisted users are handled.
- `pi-ai` supplies OpenAI Codex OAuth. Tandoor uses no API key.

## Current Implementation

Tandoor routes Telegram text, photos, documents, and voice notes through the
gateway. The gateway sends voice notes to a local Shruti service, then admits
the transcript as ordinary text to the worker. Voice notes receive text replies
by default. With hosted TTS enabled, users can tap **Hear This Message** on a
reply to get audio using Sarvam Bulbul v4 Flash with Simran. Replies too long for
the caption show a short preview, and **Read More** sends the complete original
reply as text or, if it exceeds Telegram's message limit, as a Markdown file.
If synthesis fails or Telegram rejects the voice format, the text reply is
delivered instead, unless the chat is unreachable. If Telegram may already
have received the upload, the bot reports that it could not confirm delivery
rather than sending the reply again. Text input continues to receive text replies.
Tap **Hear This Message** on a text reply to get a voice note threaded under
that message. The button is removed once Telegram confirms the voice note was
sent. For replies split across several messages, each button reads its own part.

When a question has a few useful answers, the agent can add quick-reply
buttons, such as **10:00 AM** and **11:00 AM** for a daily brief. Tapping sends
the visible choice as a reply; you can always type a different answer instead.
Only the latest set of choices remains active, for up to 24 hours.
Tandoor can also offer a useful next step after answering, such as making a
packing checklist or setting a reminder for a deadline you mentioned. An offer
does not start background work: you review and confirm the setup first.
If transcription fails, the user is asked to
send the message as text instead. Temporary input audio is removed after
transcription. STT initializes its model on startup; the TTS service starts on
the first **Hear This Message** request, so the first audio may
take longer while the service starts. Photos
are included in the model input; uploaded files are persisted inside the user's
workspace and their paths are given to the agent. The `codex_generate_image`
tool uses the shared OpenAI Codex subscription to generate or edit images in
the user's workspace. To send workspace files back to Telegram, the agent can include
`MEDIA:<path>` in its final reply. Tandoor removes the marker and uploads the
file; only regular files inside that worker's workspace are allowed.
`/new`, `/compact`, and `/abort` operate on the private conversation;
`/session` shows conversation message counts, token usage, recorded cost,
current context estimate, and runtime settings. `/help` and `/start` are also
available. `/start` greets the user in the private chat. All messages in that
chat share one conversation, including messages sent from Telegram topics that
already exist.
The existing OpenAI Codex subscription credential is shared by all isolated
workers; users are never asked to sign in. All conversations use the fixed
`openai-codex/gpt-6-luna` model with high
thinking. Provider, model, scoped-model, and thinking selection commands are
not available. Tandoor sends Telegram's typing action and starts a native draft
with Stop enabled. It stops refreshing the typing action at the first visible reply text.
The finished response uses Telegram rich Markdown.
`/session` also uses rich Markdown formatting. OpenAI sign-in uses a browser flow.
If sign in redirects to an error page, paste the full URL into the private bot
chat. Tandoor deletes that reply after forwarding it.

The worker image includes the `gog` CLI, which the agent can run directly from
its shell for Google Workspace tasks. Tandoor checks connected Google accounts
before using Gog and asks users to run `/login_google` for sign-in or
reauthorization.

When `TANDOOR_CONTEXT_DEV_API_KEY` is configured, the agent has Durable
`web_search` and `web_fetch` tools for searching and reading public pages through
Context.dev. The API key stays in the gateway; workers call it over the
authenticated integration channel and receive no provider credential. All
configured Tandoor scopes share the service key and its quota. Search queries
and requested page URLs/content are sent to Context.dev. These tools do not use
website login cookies or credentials.

### Hosted Browser

Set `TANDOOR_KERNEL_API_KEY` and `TANDOOR_BROWSER_ORIGIN` on the **gateway**
and route `/browser/app` and `/browser/app/*` on that HTTPS origin to the
existing loopback callback listener (`TANDOOR_GOOGLE_OAUTH_CALLBACK_PORT`,
default `8787`). Preserve the public `Host` header. Rebuild the worker image and
restart Tandoor after enabling it. Workers receive only a feature flag. All
browser usage is billed to Tandoor's Kernel account; end users do not need a
Kernel account. Workers need outbound access to Kernel's session WebSocket
endpoints (typically port `8443`). The shared Kernel API key stays in the
gateway.

Tandoor exposes `browser_navigate`, `browser_inspect`, `browser_act`,
`browser_download`, and `browser_request_user`. The worker controls only the
browser issued for its current task, using Playwright's native page snapshots
and element refs. The gateway owns session creation, access and cleanup. A
private Telegram button opens the React sign-in form.
Passwords and verification codes go directly to Kernel. Kernel saves
credentials by default and Tandoor reuses an isolated profile per Telegram user
and website hostname. Reauthentication may still need the user. Use
`/browser_disconnect` to list connections or `/browser_disconnect example.com`
to remove a site's saved credential and profile.

If a website, Google, GitHub, Metakip, Cloudflare, or PostHog sign-in times out, Tandoor
updates the sign-in message. Tap **Try Again** or ask for a fresh link in chat;
no exact phrase is required. A website retry keeps the original site. Signing in
saves account access but does not rerun the original request. Return to Telegram
and tell Tandoor what you want to do next.

Tandoor can click controls, use filters and tabs, fill non-secret fields, and
perform submissions or uploads the user has authorized without asking for
approval at every step. For an upload, send the file to Tandoor in Telegram
or put it in the task workspace. Browser downloads, including button-driven
downloads, return a workspace path. File transfers are capped at 10 MiB per
file. Tandoor checks the outcome of submissions and does not automatically
repeat an uncertain action.

Browsing supports public HTTP(S) sites; managed sign-in requires HTTPS. Each
browser is restricted to the exact public hostname(s) selected at creation.
Additional hostnames can be declared for known assets or redirect
destinations. A saved sign-in is attached only for the browser's primary
hostname. **Open Browser** hands temporary control to the user on request and
closes that session when they finish.

The agent can create one-time reminders and recurring work with `schedule_work`,
inspect it with `list_scheduled_work`, and cancel, pause, or resume it with the
corresponding scheduling tools. `/scheduled` lists work in the current chat;
`/scheduled cancel <ID>` cancels one. Schedules support elapsed intervals,
daily local times, and five-field cron expressions. For clock-time schedules,
the agent asks for a city only when needed and saves the resulting IANA time
zone for later use. Recurring schedules can also have a duration, after which
they stop automatically.

New watches default to quiet delivery, while requested reports still arrive
after each run. A successful check with nothing to report sends no message.
`/scheduled` shows the last check and whether it succeeded. Quiet watches can
record a first-check baseline or stop after the first delivered match. They
remember recently delivered finding keys so the same finding isn't sent again.
Verified news can still be delivered when part of a check fails. Three
consecutive incomplete checks trigger one alert until a successful check resets
the streak, and an incomplete final check is flagged too. Existing schedules keep their current
delivery setting unless changed with `/scheduled quiet <ID>` or
`/scheduled every-run <ID>`.

Schedules live in one durable service owned by the gateway, in
`gateway/schedules.sqlite`, separate from individual workers. The gateway
keeps an active and paused schedule book per user; finished execution tasks
are not scanned when listing or managing schedules. Existing schedules are
indexed on the first startup after upgrading, without changing their IDs.
Client adapters
use that same service to create and manage schedules; it resumes them after
gateway restarts and asks the user's worker to perform each run. Schedules are
created and delivered in that user's private chat. If the worker is busy when
a reminder is due, the work queues
behind the active run. If a worker was offline, overdue work runs when it
returns. Missed recurring intervals are coalesced rather than burst-replayed.
Scheduled results can include text, files, and images, just like ordinary
replies. Results and file contents are saved before delivery; each successfully
sent text chunk or file has its own durable receipt. Temporary Telegram delivery failures
are retried with capped exponential backoff, honoring Telegram's retry delay.
A definitive rejection of one part does not block the remaining parts.
If Telegram reports that a private chat
is unreachable, Tandoor cancels the reminders for that destination instead of running work
whose results cannot be delivered. A lost response or a crash between Telegram
accepting a part and saving its receipt can still duplicate that part; delivery is not
exactly-once. Cancelling withdraws a
not-yet-started scheduled input and stops future runs; work already underway or
a Telegram delivery already in flight may still complete.

Removing a user from `TANDOOR_ALLOWED_USER_IDS` and restarting the gateway
permanently cancels their future and paused schedules. A scheduled run already
underway is allowed to finish, but its result is not delivered or retried.
Restoring access does not restore cancelled schedules.

The gateway records ordinary messages before acknowledging their Telegram updates.
It hands them off in order within each conversation and retries if that worker is
unavailable; other conversations can still hand off and run messages. The worker
inbox remains the only execution queue. A restart retries an unconfirmed handoff
with the same message ID, or reconnects to work already accepted. The final reply
waits for the worker to save its text and attachments. The progress display is
optional: losing it does not stop the run or block the final reply. The Stop
button explicitly withdraws the selected queued input or stops its active run.

`/login_google` connects Google accounts through Gog's server friendly browser
flow and saves the account to that user's worker. One worker can have multiple
Google accounts; run `/login_google` again to add another. The bot sends the
authorization URL in the private chat and deletes the full callback URL after
exchanging it.

To enable Google sign in, create a **Web application** OAuth client in your
Google Cloud project and register this exact authorized redirect URI:
`https://auth.atharvaverma.com/oauth/google/callback`. Set
`TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE` to the downloaded client JSON path and
`TANDOOR_GOOGLE_OAUTH_REDIRECT_URI` to `https://auth.atharvaverma.com/oauth/google/callback`
in `.env`. Keep the source JSON
outside the repository with owner-only permissions. The gateway imports it into
a versioned Podman secret and mounts that secret read-only into workers. New
Google sign-ins use Gog's named `tandoor-web` client. If
`TANDOOR_GOOGLE_OAUTH_CLIENT_FILE` already points to your Desktop client, keep
it: Tandoor leaves its default Gog client and existing tokens alone. Gog
associates newly connected accounts with the Web client, so
existing Desktop-client accounts continue using their original client. Sign in
requests Gog's `all-user` services, including Gmail, Calendar, Drive, Docs,
Sheets, Classroom, and Contacts. Google displays the requested permissions
before the user approves them.
When rotating the Web client JSON, workers are recreated to pick up its new
versioned secret; older Podman secret versions can be removed once no containers
use them.

The gateway listens for callbacks on `127.0.0.1:8787` by default
(`TANDOOR_GOOGLE_OAUTH_CALLBACK_PORT` changes the port). Configure a Cloudflare
Tunnel public hostname `auth.atharvaverma.com` to forward to
`http://127.0.0.1:8787`. The Tunnel routes only callback traffic to the gateway
and does not expose SSH. The callback is short-lived and correlated to the
pending Gog login using OAuth `state`. If the gateway or worker restarts during
sign-in, start the login again.

OAuth tokens are persisted with owner-only file permissions under
`$TANDOOR_DATA_DIR/scopes/<scope-id>/auth/credentials.json` (the scope ID is a
non-reversible hashed directory name). They are not encrypted at rest. Each
worker can access only its own user's files. The worker's shell and filesystem
tools run as the same container user that reads its credential, so the agent
can access its own OAuth file. This isolates one user's credentials from other
workers, not from that user's agent. Gog tokens use its encrypted file keyring
in the same persistent volume. The encryption password is managed by the
gateway and provided only to that user's worker.

This is an early implementation, not Pi-TG feature parity. A richer model
selector, broad media handling, richer session controls, Codex-quality
compaction, and schedule pause/resume controls still need work. Web access is
limited to public search and extraction; interactive browser access is still
deferred. `pi-fff` and `pi-apply-patch` are not part of the runtime.

## Conversation Index Recovery

If Telegram asks for conversation repair, check `podman logs <worker>` and
the gateway logs for the failed admission (`FAILED_PRECONDITION`). An invalid
index, a missing referenced conversation, or an incomplete instruction block
stops that message. Temporary I/O errors are retried; check permissions,
mounts and disk space before changing any data.

1. Stop the gateway so it cannot restart the affected worker. Use `podman
   inspect <worker>` to identify the host directory mounted at `/tandoor`
   (`$TANDOOR_DATA_DIR/scopes/<scope-slug>`), then stop the worker.
2. Make a private backup of the **entire** scope directory, including
   `conversations.sqlite`, its WAL and journal files if present, and
   `conversation-index.json` if present. Inspect a copy, not the live database.
3. Check the Pi Durable `tandoor.telegram-conversation-index` document for
   `telegram:user:<id>:chat:<id>` first. Only when that document is absent
   does the worker consult the legacy JSON file. Its `conversations` object
   maps keys to positive safe integer IDs. A missing file or key allows new
   history to be created. **Never delete a mapping or file to clear an error.**
4. For malformed legacy JSON, restore the file from a known-good backup or
   repair the entry using an ID verified against that user's history. For a
   corrupt durable mapping or missing conversation, verify the mapping and
   history together using Pi Durable on the copy. Restore a consistent database
   backup if necessary, accounting for any newer messages first. Editing the
   JSON cannot override a durable mapping. If the intended history cannot be
   verified, keep the backup and escalate rather than guessing an ID.
5. Restart the gateway and ask the user to resend the failed message. Verify
   the original history opens and the error no longer appears.

## Configuration

Set:

- `TANDOOR_TELEGRAM_BOT_TOKEN`
- `TANDOOR_ALLOWED_USER_IDS` (comma-separated Telegram IDs allowed to use the
  bot in private chats)

Optional:

- `TANDOOR_DATA_DIR` (defaults to `~/.local/share/tandoor`)
- `TANDOOR_WORKER_IMAGE` (defaults to `localhost/tandoor-worker:dev`)
- `TANDOOR_PODMAN` (defaults to `podman`)
- `TANDOOR_GOOGLE_OAUTH_CLIENT_FILE` (optional existing/default Gog OAuth client path; keep it if existing accounts use the Desktop client)
- `TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE` (Web application OAuth client JSON path; required for callback-based `/login_google`)
- `TANDOOR_GOOGLE_OAUTH_REDIRECT_URI` (Google callback URI; defaults to the `auth.tandoor.atharvaverma.com` callback above)
- `TANDOOR_GOOGLE_OAUTH_CALLBACK_PORT` (gateway's loopback callback listener; defaults to `8787`)
- `TANDOOR_CONTEXT_DEV_API_KEY` (optional; enables `web_search` and `web_fetch` with one gateway-owned key shared across scopes)
- `TANDOOR_MCP_SERVERS_JSON` (optional additional MCP server configuration; Metakip, Cloudflare, and PostHog are built in)
- `TANDOOR_MCP_OAUTH_REDIRECT_URI` (optional public HTTPS callback; defaults to the Google callback host with the MCP callback path)

Ask Tandoor to connect Metakip, GitHub, Cloudflare, or PostHog in a private chat, or let
it check whether sign-in is needed when a request needs account access. A
missing tool alone won't trigger a sign-in button. Each new button replaces
the previous one for that integration. Approve access, then repeat the request.
If you want a deliverable directly in Telegram, ask for it in chat; no Metakip
sign-in is needed for that format.

Metakip is built in at `https://mcp.metakip.com/mcp`. You can also connect
directly with `/login_metakip`. Tandoor requests `offline_access` so each
user's Metakip access token can be refreshed without repeating sign-in. Tokens
are stored in that user's worker volume. Use
`/cancel_login_metakip` to cancel an in-progress sign-in and `/logout_metakip`
to disconnect Tandoor's local credentials. This does not revoke the grant at
Metakip; remove Tandoor from Metakip's connected apps to revoke it there.

### GitHub MCP

To enable `/login_github` and `/logout_github`, register a
[GitHub OAuth App](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
or [GitHub App](https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md#oauth-support-on-github).
Set its authorization callback URL to the gateway's `TANDOOR_MCP_OAUTH_REDIRECT_URI`
(the public HTTPS URL ending in `/oauth/mcp/callback`). Generate a client secret
and configure the official hosted server in `TANDOOR_MCP_SERVERS_JSON`:

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "oauth": {
        "clientId": "YOUR_CLIENT_ID",
        "clientSecret": "YOUR_CLIENT_SECRET"
      }
    }
  }
}
```

Keep the secret in the gateway's private environment, not in source control or
Telegram. The gateway handles GitHub sign-in and token renewal; each worker
receives only its own user's GitHub access token. Without `oauth.scope`, Tandoor
requests all OAuth scopes advertised by the hosted MCP server; GitHub users can
grant less. Set `oauth.scope` only if you want to request a narrower set. GitHub
Apps get access from their
configured permissions and installations. Restart the gateway after
configuring it, then use `/login_github` in a private chat. `/logout_github`
also cancels pending sign-in and removes the user's saved GitHub tokens from
Tandoor; revoke the authorization in GitHub settings to remove the grant there.

### Cloudflare MCP

Use `/login_cloudflare` in a private chat to connect to the official
[Cloudflare API MCP server](https://mcp.cloudflare.com/mcp). Like Metakip,
Cloudflare uses dynamic OAuth client registration and the existing public
`/oauth/mcp/callback` route. No client ID, client secret, API token, or `cf` CLI
is required. On Cloudflare’s consent screen, select **Full access** for the
widest tool coverage, or choose fewer permissions. Cloudflare requires you to
select write access yourself; Tandoor cannot preselect it. If a tool call asks
for more scope, run `/login_cloudflare` again to approve it, then retry the task. Closing the
consent page does not clear the permission request.

Tokens are stored in that user's worker volume. Workers without saved Cloudflare
tokens don't contact the MCP server at startup. `/logout_cloudflare` removes
the saved tokens from Tandoor and cancels any pending Cloudflare sign-in. It
does not revoke the grant at Cloudflare; use
[Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization)
to revoke it there. To disable the integration, set
`"cloudflare": {"url": "https://mcp.cloudflare.com/mcp", "enabled": false}`
inside `mcpServers` in `TANDOOR_MCP_SERVERS_JSON`. The name `cloudflare` is
reserved for the official endpoint; use a different name for a custom server.

### PostHog MCP

Use `/login_posthog` in a private chat to connect to PostHog's hosted
[MCP server](https://posthog.com/docs/model-context-protocol). Tandoor uses the
official `https://mcp.posthog.com/mcp` endpoint and PostHog's OAuth flow; no
API key or operator-side OAuth credentials are needed. Approve access in
PostHog, then retry your request. `/logout_posthog` removes the saved token
from Tandoor, and `/cancel_login_posthog` cancels a pending sign-in. To revoke
the grant as well, remove Tandoor from your connected apps in PostHog. To
disable the integration, set
`"posthog": {"url": "https://mcp.posthog.com/mcp", "enabled": false}` inside
`mcpServers` in `TANDOOR_MCP_SERVERS_JSON`.

### Additional MCP Servers

Additional MCP servers can be configured by the Tandoor operator using the
common client configuration shape with a top-level `mcpServers` object. For
example:

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://example.com/mcp",
      "oauth": { "scope": "documents.read" }
    }
  }
}
```

GitHub OAuth tokens are stored per user in the gateway data directory. Other MCP
OAuth tokens are stored in each user's worker data directory. Metakip, GitHub,
Cloudflare, and PostHog have Telegram sign-in commands. Servers can use dynamic client registration or
a configured `oauth.clientId`; optional OAuth client settings belong in that
server's `oauth` object. Client ID Metadata Documents are not supported yet.
Set `TANDOOR_MCP_OAUTH_REDIRECT_URI` if the default callback URL or host
does not match the HTTPS URL routed to this gateway. The MCP OAuth callback
path must be `/oauth/mcp/callback`; it uses the port configured by
`TANDOOR_GOOGLE_OAUTH_CALLBACK_PORT`. Start sign-in again if the gateway or
worker restarts before the browser callback completes.

Both Streamable HTTP and stdio servers are supported, but static HTTP `headers`
and stdio `env` values are rejected so gateway configuration cannot give every
user the same MCP account. Stdio commands must already be installed in the
worker image. MCP tools are available to Codemode scripts, not directly to the
model. OAuth client settings such as a registered `clientSecret` identify the
Tandoor OAuth application; each user's resulting access tokens remain private
to that user's worker.

Remote Streamable HTTP servers must use HTTPS. Plain HTTP is accepted only for
localhost/loopback servers used during local development.

An MCP server that fails to connect during worker startup is logged and skipped;
the worker and other configured servers remain available. Tandoor tries each
server at most twice within a 10-second startup budget. Before retrying a stdio
server, it waits for the failed process to close; if cleanup uses the remaining
budget, it skips the retry rather than start overlapping processes.

MCP requests time out after 60 seconds by default. Set a server's `timeout` in
seconds to change that limit for all its tools, for example `"timeout": 120` for
two minutes. A Codemode script can set a separate deadline for that one script
with a first line such as `// @options: {"timeout_ms": 120000}`. This deadline
is unset by default; it does not override the MCP request timeout.

Build the worker, STT, and TTS images, then start the gateway:

```sh
podman build -t localhost/tandoor-worker:dev -f apps/worker/Containerfile .
podman build -t localhost/tandoor-stt:dev -f apps/stt/Containerfile .
podman build -t localhost/tandoor-tts-sarvam:dev -f apps/tts/Containerfile .
pnpm run dev
```

The STT image runs the local Shruti model used to transcribe Telegram voice
notes. The gateway durably submits each note as an idempotent job and checks its
status without holding a request open while it waits. Both services can restart
without losing the message, queued work, or a completed transcript. The gateway
keeps its audio while the job is queued or running. After saving a transcript,
or recording a final transcription failure, the gateway removes the audio from
its current receipt and saved history. The STT service drops its audio when the
job finishes and retains the result for retries. Old completed STT jobs are
cleaned up after 30 days. The gateway transcribes voice notes independently of
worker admission order. If STT is temporarily unavailable, the gateway retries
until three minutes after accepting the note, then asks for text, even if an
earlier message is still waiting for admission. A confirmed model load failure
skips retries. The existing
OpenAI Codex OAuth credential is seeded into the shared credential store on
first worker startup. `/start` greets the user in the private chat.

Voice replies are synthesized as durable, authenticated TTS jobs. The TTS
service queues one inference at a time, persists completed audio for gateway
retries, and removes old jobs after seven days. The gateway retries transient
failures when retrieving completed audio, but failed or interrupted Sarvam
synthesis falls back to text rather than replaying metered requests. The
**Read More** button retains the reply text, not attachments, for seven days.
Callback deduplication expires with the button. Pending **Read More** attempts
stop at expiry. Neither the reply nor its failure notice is retried when
Telegram may already have accepted it.
Expired requests are not started, and results that finish after the request
deadline are discarded. Running inference has its own execution limit; a
request expiring does not restart the shared service. If model initialization
fails, the service marks queued jobs as failed and clears their inputs.
Both services can return completed results while the model reloads. Neither
voice container is required to start text workers.

### Configure Hosted Voice Replies

Voice replies fall back to text when no Sarvam API key file is configured.
To stop hosted TTS, unset `TANDOOR_SARVAM_API_KEY_FILE` and restart the gateway.
The gateway removes the TTS container before it starts accepting messages.
New messages don't offer playback, and existing playback buttons report that
audio is unavailable.
Before configuring hosted TTS, tell users that reply text selected for audio
is sent to Sarvam, including any connected-account information it contains.
Incoming voice notes are still transcribed locally.

Set `TANDOOR_SARVAM_API_KEY_FILE=/absolute/path/to/key` in the gateway environment
and restart the gateway. The file should contain only the API key and be
readable only by the gateway user. Podman mounts the key as a secret into the
TTS container; agent workers never receive it. To rotate the key, replace the
file and restart the gateway. When the new TTS container starts, the gateway
removes superseded secrets for that container.

Sarvam uses `bulbul:v4-flash` with `simran_enhi_companion` for Hindi, English,
and code-mixed speech. Long text is split into requests within Sarvam's
2,500-character limit and joined into one Telegram voice note. No new chunk
requests start after the voice reply deadline.

On upgrade, pending replies from the previous offline service fall back to text
rather than being sent to Sarvam. The gateway deletes the offline job database,
including old text and audio, when it removes the offline container at startup
or replaces it on first use. This does not delete the hosted TTS or
transcription databases. You can also remove the old offline image.

Rebuild the worker image after changes to worker code or the gRPC protocol.
Rebuild the STT image after changes to its Shruti adapter, and the TTS image
after changes to its Sarvam adapter. Rebuild both images after
changes to the shared voice-job runtime. The gateway checks for rebuilt images
every 30 seconds while a voice service is connected and on startup or
reconnection. Job requests reuse the HTTP endpoint between checks. If the
optional TTS image is missing, voice replies fall back to text without waiting
for the synthesis deadline. The services use the same job schema in separate
databases. The STT database remains readable by the previous STT image if you
roll back.
The gateway rejects incompatible worker protocols with a rebuild instruction.
`pnpm run protocol:generate` derives TypeScript types from `worker.proto`; the
typecheck and worker image build both run it automatically.

The bot only responds to allowlisted users in private chats. Group chats are
not supported. Tandoor does not create or reply to Telegram topics.
