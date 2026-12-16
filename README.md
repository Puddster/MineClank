# MineClank

A local web console for managing Mineflayer bots. The Node service owns Minecraft connections and streams bot state and server messages to the React dashboard over WebSockets.

## Requirements

- Node.js 20.19 or newer
- PostgreSQL 14 or newer (the example Compose file runs PostgreSQL 17)
- One Microsoft-authenticated Minecraft account per bot profile
- Access to a Minecraft server you are authorized to use

## Configure bots

Add and manage bot profiles from the dashboard. Select **Add bot** to enter a bot name, Minecraft username, server host and port, authentication type, optional version, physics setting, join commands, and quick commands. Use each bot's **Settings** tab to edit or delete its profile and choose whether it starts automatically. Editing or deleting a connected bot stops it first; its Microsoft authentication cache stays on disk if its profile is deleted.

Each bot belongs to the user who added it. Bots, their logs, chats, inventories and Microsoft sign-in codes, saved messages, pin boards, notification settings and push devices are visible only to their owner; another user's bot behaves as if it did not exist. Bot names need only be unique per user. `MAX_BOTS_PER_USER` limits how many bots each user can add (default 10, `0` for no limit).

Bot profiles, auto-start preferences, and cached Minecraft skin URLs are stored in PostgreSQL. Profiles in `configs/bots/*.json` are imported once on the first startup to migrate existing installations; afterward, the database is the source of truth. Bots, saved messages and push devices from before user accounts have no owner until the first address in `ADMIN_EMAILS` signs in; that user then owns them (a name they already use gets a suffix). If `.data/bot-settings.json` exists from an earlier version, its auto-start choices are included in that import. The server looks up each configured Minecraft username through Mojang's public profile services, so bot heads can appear in Fleet while bots are offline. Successful lookups are cached for seven days and missing skins for one day. Keep the database and `.auth/` private and persist them across deployments.

Authentication profiles remain separate per bot under `.auth/<bot uuid>/`; folders from earlier versions named `.auth/<bot name>/` are renamed once on startup. Mineflayer creates the directory on first login. Use Microsoft authentication for Microsoft accounts; choose offline only for servers that permit offline accounts. Starting a Microsoft-authenticated bot automatically displays a temporary device code in the dashboard when Microsoft authorization is required. From **Settings → Start Microsoft sign-in**, you can stop the bot, clear only its login cache, and start a fresh sign-in. Optional join commands are sent six seconds after each spawn and repeated on reconnect. Each must be a single-line slash command; up to 20 commands of at most 256 characters are accepted.

Device codes are shared only with signed-in dashboard clients and are kept in memory for the active sign-in flow; they are never written to the database or logs. The private OAuth device credential and access tokens are not sent to the browser.

### Authentication cache

Microsoft auth profiles are stored separately per bot under `.auth/<bot uuid>/`. Mineflayer creates the directory on first login. To reuse an existing cache, copy the **contents** of that account's Mineflayer cache folder into the matching `.auth/<bot uuid>/` directory (the UUID is the `id` in `/api/bots`), preserving the hashed cache filenames. Keep `.auth/` private and never commit or share its files; they contain authentication tokens. Use `auth: "offline"` only for servers that permit offline accounts.

## Database

The server needs a PostgreSQL database in `DATABASE_URL`, for example `postgres://mineclank:secret@127.0.0.1:5432/mineclank`. Schema migrations in `server/migrations/` are applied automatically on startup and recorded in the `schema_migrations` table.

### Upgrading from SQLite

Earlier versions stored data in SQLite files under `.data/`. Import them once, into an empty database, **before** the first start on PostgreSQL; otherwise the server generates a new push key and devices must enable notifications again. The import refuses to run if the database already has data.

```powershell
$env:DATABASE_URL = 'postgres://mineclank:secret@127.0.0.1:5432/mineclank'
npm run db:import-sqlite
```

With Docker Compose, start only the database and run the import in a one-off container that mounts the old data volume:

```sh
docker compose -f docker-compose.example.yml up -d postgres
docker compose -f docker-compose.example.yml run --rm mineclank node scripts/import-sqlite.js
docker compose -f docker-compose.example.yml up -d
```

The SQLite files are left untouched; delete them once you have checked the imported data.

## Run locally

Start a PostgreSQL database and set `DATABASE_URL` in `.env` (see `.env.example`). One way is Docker:

```powershell
docker run -d --name mineclank-postgres -e POSTGRES_USER=mineclank -e POSTGRES_PASSWORD=change-me -e POSTGRES_DB=mineclank -p 5432:5432 postgres:17-alpine
npm install
npm run dev
```

Configure sign-in first (see [Sign-in](#sign-in)); the quickest local option is proxy mode with `MINECLANK_DEV_USER`. Open the Vite URL printed in the terminal. The development server proxies API and WebSocket traffic to the Node service. Use **Add bot** in the Fleet panel to create the first profile.

## Sign-in

Everyone signs in before using the dashboard. Set `ADMIN_EMAILS` to the administrators' addresses; they can always sign in and are given the admin role. Everyone else must match `ALLOWED_EMAILS`, a comma-separated list of exact addresses, `*@example.com` for a whole domain, or `*` for any account. The list is checked at every sign-in, so removing an address stops new sign-ins for it. Accounts are matched by verified email address.

### Admin controls

Admins open **Admin** from the user menu (`/admin`) to see every user and bot and the audit log. From there they can:

- **Stop** a bot immediately. It stays stopped (and skips auto-start) until its owner starts it again.
- **Block** a bot. It stops and cannot be started, also by auto-start, until an admin unblocks it. The owner sees "Blocked by admin" and the reason.
- **Block** a user. Their sessions end and their open dashboards close, all their bots stop, and they cannot sign in or start bots until unblocked. Admins (and yourself) cannot be blocked; remove an address from `ADMIN_EMAILS` first, and it loses the admin role at its next sign-in.

- **View as** a user. The admin's dashboard shows that user's bots, logs, chat, DMs, saved messages and settings, with a banner at the top. The view is read-only: the server refuses every change, whatever the page shows. The user is not notified. It applies only to the admin's current session (with proxy sign-in, to the admin until **Stop viewing** or a server restart) and ends at sign-out.

The **Stats** section charts recorded bot activity over 7 days to a year: connections, kicks and disconnects with their reasons, deaths, Microsoft sign-in failures, the most-used servers and commands, and bots per user. Commands are recorded as the full command line, but the arguments of sign-in commands such as `/login` and `/register` are replaced with `[redacted]`, and plain chat is not recorded. Raw events are deleted after `BOT_EVENT_RETENTION_DAYS` (default 365; `0` keeps them forever).

Every admin action is written to the `audit_log` table with who did it, when, from which address and why, in the same transaction as the change. The table refuses updates and deletes.

### Google (default)

1. In the Google Cloud console, create an OAuth client of type **Web application**.
2. Add `<PUBLIC_URL>/auth/callback` as an authorized redirect URI, for example `https://bots.example.net/auth/callback`. For local development add `http://localhost:5173/auth/callback` and set `PUBLIC_URL=http://localhost:5173`.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `PUBLIC_URL` (the exact browser origin, no path).

Sign-in uses the OpenID Connect authorization code flow with PKCE, state and nonce. Sessions are kept in the database; the browser only holds a random `HttpOnly`, `SameSite=Lax` cookie (`Secure` and `__Host-` prefixed when `PUBLIC_URL` is HTTPS). A session lasts 14 days from its last use and at most 90 days; actions sent from an open dashboard count as use, an idle open tab does not. Signing out ends the session and disconnects its open dashboards, and open dashboards are rechecked every minute, so an expired session, a changed role or the end of **View as** disconnects them too.

### Trusted reverse proxy (alternative)

Set `AUTH_PROVIDER=proxy` to let a reverse proxy, such as oauth2-proxy, identify users instead. The server then trusts `PROXY_USER_HEADER` (default `x-auth-request-user`) as the account id and `PROXY_EMAIL_HEADER` (default `x-auth-request-email`, falling back to the user header) as the email address, and applies the same admin and allowlist rules. The proxy must authenticate users, strip any client-supplied identity headers and inject its own; never expose the server directly in this mode. Only origins in `ALLOWED_ORIGINS` may open the WebSocket. `REQUIRE_PROXY_AUTH=true` from earlier versions still selects this mode.

For local development without Google, start the server with `AUTH_PROVIDER=proxy` and run Vite with `MINECLANK_DEV_USER=you@example.com`; the Vite dev proxy then sends that identity, standing in for a real proxy.

## Production and reverse proxy

Build the client and start the server with `NODE_ENV=production`. Set `HOST`, `PORT`, `ALLOWED_ORIGINS` and the sign-in settings above in the process environment or a local `.env` file.

Keep the backend unreachable directly from the LAN or internet. Bind to `127.0.0.1` when the proxy is on the same host; for a container network, bind to the container interface and expose the service only on a private network shared with the proxy. Set `ALLOWED_ORIGINS` to the exact browser origin, including scheme and port where applicable.

```powershell
npm run build
$env:NODE_ENV = 'production'
npm start
```

## Limits and security

- **Target servers.** Bots refuse to join private, loopback, link-local and other internal addresses (`10.0.0.0/8`, `192.168.0.0/16`, `127.0.0.1`, `localhost`, `*.local`, single-label names such as `postgres` and so on), so a user cannot point a bot at the server's own network. The check runs when a profile is saved and again before every connection, against the host's resolved addresses and, on the default port, its Minecraft SRV record. Set `ALLOW_PRIVATE_TARGETS=true` to join a server on your own network. `TARGET_DENYLIST` adds servers nobody may join: host names (`bad.example.net`), whole domains (`*.example.org`, which includes `example.org`), IP addresses and CIDR ranges. A bot whose server is refused stops with "Connecting to this server is not allowed" and does not retry.
- **Rate limits.** Each signed-in person may send `ACTIONS_PER_SECOND` dashboard actions per second (default 10) with a burst of `ACTION_BURST` (default 40), across all their tabs and the admin page; extra actions are refused with "Too many requests". An admin viewing as someone counts against their own limit.
- **Connections.** Each person may hold `MAX_SOCKETS_PER_USER` open dashboards (default 10); further ones are refused until one closes.
- **Headers.** Every response carries a strict Content Security Policy (scripts, styles and connections only from the dashboard itself, plus Google Fonts and Minecraft skin images), `X-Frame-Options: DENY`, `nosniff`, a same-origin referrer and opener policy, and over HTTPS `Strict-Transport-Security`. Behind a reverse proxy, HTTPS is detected from `X-Forwarded-Proto`, which is trusted from loopback and private addresses only.

## Container deployment

GitHub Actions runs tests, lint, and the frontend build on pull requests to `main`. It builds the Docker image for those checks and publishes it to `ghcr.io/puddster/mineclank` on pushes to `main` and version tags matching `v*`.

The example Compose file uses Google sign-in by default; put `PUBLIC_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAILS` and optionally `ALLOWED_EMAILS` in `.env` (or set `AUTH_PROVIDER=proxy` behind an authenticating proxy). Set the exact dashboard origin in `ALLOWED_ORIGINS`:

```sh
docker network create proxy
printf 'ALLOWED_ORIGINS=https://bots.example.net\nPUBLIC_URL=https://bots.example.net\nADMIN_EMAILS=you@example.net\nPOSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)" > .env
# then add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env
docker compose -f docker-compose.example.yml pull
docker compose -f docker-compose.example.yml up -d
```

To run the multi-user beta (for example on a staging server), add `MINECLANK_TAG=beta` to `.env`; the `beta` image is built from the `feature/postgres-foundation` branch on every push, after the tests pass. Give staging its own Google OAuth client or add its `/auth/callback` URL to the existing one.

Change the origin to match the proxy URL. The Compose service is not published on a host port; attach the proxy to the same external Docker network and proxy traffic to `mineclank:3001`. The named `mineclank-auth` volume persists Microsoft login tokens, and `mineclank-postgres` persists the database (bot profiles, saved messages, pin boards and notification settings). PostgreSQL is only reachable on the Compose project's internal network. The `mineclank-data` volume holds the SQLite files of earlier versions for the one-time import, and legacy bot JSON files can remain mounted read-only for the first-start profile import. Keep all volumes private. If the GHCR package is private, authenticate Docker to `ghcr.io` on the deployment host before pulling.

## Dashboard controls

Each bot has a pin board above its tabs. Select the pin icon to enter edit mode, then select Player Status tiles, inventory slots, or saved messages to add or remove them. Drag the handles or use the arrow buttons to reorder pins; select a board item in edit mode to remove it. Inventory pins follow slot positions, including empty slots, rather than individual items. Outside edit mode, pinned inventory slots open the Inventory tab and pinned messages fill the command box. Boards are stored in the database and shared between connected browsers.

The dashboard shows bot connection state and current position. The default Player Status tab shows health, hunger and saturation, air, experience, game mode, alive/sleeping status, and current connection session time. Use **Edit tab order** beside the tabs and the left/right controls on each tab to rearrange them, or **Reset tab order** to restore the default order. The order is saved in this browser profile and applies to all bots, not other browsers or devices. The first available tab opens on page load; changing bots keeps the selected tab unless it is unavailable, in which case the first available tab is selected. Notifications and Server Menu appear dimmed in edit mode when unavailable but can still be ordered; opening a server menu still automatically selects it. Tabs show icons only on small screens and icons with labels on larger screens. Session time is how long this bot has been connected; total server playtime is not generally available unless the server exposes it. Login throttling and Mojang session-service errors use a longer exponential reconnect cooldown, starting at one minute, to avoid repeatedly retrying rejected or interrupted logins. Use **Stop reconnecting** while a bot is connecting or waiting for a retry to cancel its retry timer and stop the connection attempt. Inventory-style server menus opened by commands such as `/vault`, `/pv`, `/ah`, `/shop`, or `/kits` appear in the Server Menu tab. Within Server Menu, left-click, right-click, and shift-click on menu or player inventory slots are forwarded to Minecraft, allowing items to be moved between the player inventory and server containers. Menu buttons can trigger server actions such as purchases.

In the player Inventory tab, click a slot to inspect it, or drag an item to move it, merge compatible stacks, or swap occupied slots. On touch screens, hold briefly before dragging; scroll normally without holding. Keyboard users can pick up an item with Space, choose a destination with the arrow keys, and press Space again to move it or Escape to cancel. Shift-click retains Minecraft quick transfer. Right-click an occupied slot, press Shift+F10, or use the selected item's actions button to open the Drop 1 / Drop All context menu. Drop All requires confirmation. Armor slots require a single compatible equipment item; offhand accepts any item. Close an open server container before managing the player inventory.

Hover over a shulker box or focus its slot with the keyboard to preview its contents. Press Escape to dismiss the preview. This works in the Inventory tab and in both **Menu items** and **Your inventory** on the Server Menu tab. In the Inventory tab, you can also select the slot (including on touch screens) to inspect its contents in the details panel.

The Saved Messages tab stores reusable one-line chat messages and commands in the database, shared across bots. Search/filter by category, edit or delete entries, and use `{{placeholder}}` variables; selecting an entry only fills the command box and never sends it. The command field keeps the last 100 sent messages and commands per bot for the current browser session; use Up/Down to browse and return to your draft. Clicking an Online Players tile switches to Live Stream, fills `/msg <username> `, and focuses the command field with the cursor at the end; it does not send the message. Matching chat names support the same action; hover over a linked name to see its Minecraft username. Unmatched or ambiguous names remain plain text. Use the per-bot stop control to disconnect a bot, Start bot to reconnect it, or the command field for chat and slash commands. Configure up to 10 single-line slash commands of at most 256 characters as quick commands in each bot profile; their buttons send immediately instead of filling the command box. New bots start with `/bal` and `/spawn`, which can be edited or removed. Existing bots without a quick-command setting start with no quick commands. Command allowlists are not enforced in this initial version; only grant dashboard access to trusted users.

The Direct Messages tab groups conversations by Minecraft username. It captures incoming messages formatted like `[survival] [Player -> me] message` and outgoing `/msg` and `/w` commands, including on-join commands; other server-specific formats and aliases are not captured. Outgoing entries record commands sent, not confirmed delivery. History is held in the bot record and shared with connected dashboard clients, survives bot stop/start and browser refresh, and is cleared when the bot is removed or the backend restarts. It is not limited by the live feed's 200-line limit, so memory use grows with the history. Existing feed lines are not imported retroactively.

## Push notifications

The **Notifications** tab configures alerts for each bot. Enable individual alerts for unexpected disconnects or kicks, incoming direct messages, death, low health, hunger or air, and nearby players. All alerts are off by default; the initial stat thresholds are 6/20 and the nearby radius is 32 blocks. Settings are shared across browsers, while each device must separately select **Enable** and grant notification permission. Use **Test** to check delivery; **Disable** removes that device's subscription. Every subscribed device receives the enabled alerts for every bot.

Browser push requires HTTPS or localhost, a browser and operating system with Web Push support, and outbound HTTPS access to Google, Mozilla, Apple, or Windows push services. The Notifications tab is hidden when the browser or current connection does not support Web Push. On iOS/iPadOS, add MineClank to the Home Screen and enable notifications from the installed app. Set `PUSH_VAPID_SUBJECT` to a contact URI such as `mailto:admin@example.net`. Notification rules, device subscriptions and the server's private push key are stored in the database; keep it private and persistent. Replacing the push key requires devices to enable notifications again. Messages and kick reasons may be visible on lock screens. Delivery is best-effort, and the Node service must be running even when the dashboard is closed.

Direct-message alerts use the formats described above. Nearby alerts use 3D distance to currently tracked players, normally checked every two seconds; unavailable positions cannot trigger an alert. Newly nearby players are combined into a single alert, sent at most once per minute per bot; players detected during the cooldown (for example when a bot joins a busy hub or a server restarts) are grouped into the next alert. Low-stat alerts fire when a threshold is crossed, with a one-minute cooldown for repeated crossings. Disconnect alerts exclude deliberate stops and avoid repeated alerts during a reconnect cycle.

## Checks

```powershell
npm test
npm run lint
npm run build
```

Tests use mocked Mineflayer clients and do not connect to a live Minecraft server. Store tests need PostgreSQL: set `TEST_DATABASE_URL` to a database the tests may create and drop schemas in. Without it they are skipped locally; CI always runs them.
