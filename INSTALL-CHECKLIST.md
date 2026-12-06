# First install on a real HCU: checklist

Safest first. **Nothing in this project has run on a real HCU yet**, and the Docker build has never been run. Expect to fix things. Stop at any step that does not look right.

## Before you start

- Back up / export the HCU configuration in the usual way (HCUweb / app) before installing anything.
- **Old plugins.** The new module reads the HCU and its own data folder; it does not touch the old plugins' data.
  - Can keep running side by side: Advanced Rules, Climate, Reports, Ready, Shelly, Ecowitt. Caution: two systems commanding the same devices (old Rules and new Rules, old Climate and new Climate) will fight. Keep new rules and Climate zones empty, or in dry run, while the old ones run.
  - **Cannot**: Sigenergy. The inverter allows one Modbus client. **Stop the old Sigenergy plugin before enabling the Sigenergy connector** here (the connector is off until a host is set).
  - Ecowitt: the console can push to only one target (host/path/port); pointing it here moves it away from the old plugin.
- `hm.ignorePluginDevices` is on by default (switch on `/hm`). It skips devices of type `PLUGIN_EXTERNAL`, i.e. other plugins' virtual devices (73 of 189 devices on the HCU that was inspected). Leave it on while old plugins run.
- Ports: this module uses **8820** (admin) and **8821** (user app). The old plugins use 8791 to 8810; HCU-reserved ports must not clash. Check on your HCU before installing. Ports can be changed with `ADMIN_PORT` / `USER_PORT`, but the Dockerfile only EXPOSEs 8820, 8821 and 9821 (the optional external user port, off by default).

## Step 0: read-only diagnostics (already done from a Mac)

A diagnostic client was registered on the HCU with the activation-key flow on port 6969; its token is kept in a file outside the project. It only reads (no commands were sent). It may still exist on the HCU under the name 'Advanced Controller diagnostics' (plugin id `de.lueckel.advanced-controller.diag`). Delete it in HCUweb or the app when it is no longer needed.

What was learned (`UNIFIED_MODULE_DESIGN.md` section 14, HCU with 189 devices, 130 groups):

- The Connect API on port 9001 accepts a LAN client.
- DISCOVER arrives about 66 ms after connect.
- HEATING groups carry `actualTemperature`, `humidity`, `valvePosition`, `windowState`, `setPointTemperature`, `minTemperature`, `maxTemperature`, `controlMode`, `metaGroupId`.
- Events arrive as batched transactions (DEVICE_CHANGED plus several GROUP_CHANGED) with **no origin field**, so manual-change detection stays a heuristic.
- The mapper turned the real state into 375 entities in about 3 ms.
- 73 devices are `PLUGIN_EXTERNAL`.

Not learned: anything about running a plugin container on the HCU.

## Step 1: build the image and install

1. Needs Docker with buildx, `gh` logged in (a GitHub token with access to the private `homematic-tools` repo), Node.
2. `./build.sh` runs `npm test`, builds for `linux/arm64` with `--provenance=false` (without it the HCU rejects the upload), and writes `AdvancedController_0.2.2.tar.gz`. **It has never been run in this project and may need fixes.**
3. Optional: `./build.sh --check` runs the image locally without `/TOKEN` and checks `/health` on both ports. Also never run.
4. Upload the tar.gz in HCUweb under Plugins as a local plugin (metadata scope `LOCAL`). If the HCU says "Plugin nicht valide", check the base image, the manifest (provenance) and the metadata label first.

## Step 2: first start with diagnostics

Set these environment variables for the first start, if the plugin UI lets you (otherwise rebuild with `ENV` lines in the Dockerfile; how to set env vars on the HCU was not verified):

```
STARTUP_PROFILE=1
HM_LOG_EVENTS=1
ARBITER_CAPTURE=1
```

Read the plugin log in HCUweb.

Good looks like:

- The plugin connects to the HCU and a DISCOVER_RESPONSE is sent promptly (design target: well under 200 ms; fake-HCU test enforces that, the HCU itself is unmeasured).
- A `PROFILE {"maxLagMs":...,"atMs":...,"big":[...]}` line about 5 s after start. Lag peaks above about 300 ms are a concern (the cold first rules pass is the known candidate).
- Entities appear on `/` (hundreds, similar to the 375 seen in Step 0).
- The history recorder starts without errors, no repeated reconnects.
- `HM_LOG_EVENTS=1` logs raw events; they are verbose, turn it off after the first days.

Capture file: `DATA_DIR/capture.ndjson` (default `/data/capture.ndjson`), also served at `GET /api/v1/capture` on the admin port (404 if capture is off). One JSON object per line with command/state/echo timing. Download it to a Mac and inspect with `jq`.

## Step 3: verify the two-ports assumption

From a LAN machine:

```
curl -i http://<hcu-ip>:8820/health
curl -i http://<hcu-ip>:8821/health
```

Both should return `ok`. Whether the HCU plugin framework publishes two ports from one plugin is **unverified**. If only one port is reachable:

- The code has two separate servers and no single-port mode, so this needs a code change (not done). Stop here and report which port, if any, is reachable.
- Also check the `webUi` link in HCUweb opens the admin page.

The Host check: opening the admin page by an IP, `localhost` or `*.local` name works; any other name gets 421 unless listed in `ADMIN_ALLOWED_HOSTS`. The user port has the same check: use `USER_ALLOWED_HOSTS` if the app is opened by a DNS name.

## Step 4: admin password first, then users and panels

1. Open `http://<hcu-ip>:8820/`. A banner says the admin is not password protected. Set a password and **save the recovery link** it shows.
2. Check login on a second browser. Note: the admin login uses a synchronous scrypt; time one login on the HCU (not measured); each attempt blocks the event loop.
3. Leave the AI provider on `/ai-settings` **OFF**. It is off by default; it can only be switched on with URL, model, API key and the admin password set. Pasted drafts work without it and nothing runs until you approve.
4. `hm.ignorePluginDevices` defaults to on (see `/hm`); leave it on unless you want other plugins' virtual devices as entities.
5. `/panels`: create users (name, role, PIN), then panels and tiles. Sign in at `http://<hcu-ip>:8821/` as the user.

## Step 5: Climate stays in dry run

1. On `/climate`, map inputs and define zones. Zone control is a **dry run** by default: it shows "would set" values and sends no commands.
2. For a few days compare "would set" with what the HCU's own profiles do. Look for wrong schedules, wrong time zone, missing outdoor values (without forecast or outdoor input Climate falls back to the plain schedule).
3. Switch live for **one zone** only, with a window-open scenario test: open the window and check that the setpoint is lowered and restored afterwards. Check "Why is the room paused?" on the user app.
4. Climate never changes a thermostat's operating mode and holds a manual change until its next change. Verify that on the real thermostat.

Outdoor lighting (`/lighting`) works the same way: keep every area in dry run for a few nights, compare "würde setzen" with what you expect, and only then press "Live schalten" for one area at a time.

## Step 6: echo timing and manual-override detection

Manual changes (wall switch, thermostat knob, HCU app) are detected because a state change that matches no pending command counts as manual and takes a lease. Real HCU timing is unknown.

1. With `ARBITER_CAPTURE=1`, send a few commands from `/` (a lamp, a shutter, a thermostat) and also change the same devices by hand. Fetch `/api/v1/capture`.
2. Compare the time between a command and its echo event with the echo windows: shutter 180 s, lock 30 s, everything else 15 s. If echoes arrive later than the window, they are treated as manual. Tune with `ARBITER_ECHO_WINDOW_MS` (one value for all capabilities).
3. False leases: the lease list on `/` (or `GET /api/v1/leases`) shows an entity held by a person right after a command from rules/Climate, or held after an HCU reconnect. Effects: rules and Climate skip that entity ("manual override"). Fix: delete the lease on `/`, widen the window, re-test. If it keeps happening, do not rely on automation for that device class and report the capture.
4. After an HCU reconnect, entities are marked unavailable first to avoid false leases (tested against the fake HCU only).

## Step 7: enable optional parts one at a time

Check logs and entities after each.

- **Forecast** (`/forecast`): off by default. Enabling sends the home location (latitude and longitude rounded to 2 decimals, about 1 km) to api.open-meteo.com. Set kWp (or module fields with tilt, direction and shading, calculated locally) only if you want PV forecast bars. Needs outbound HTTPS from the HCU (unverified). Free tier is non-commercial; attribution CC BY 4.0.
- **Sigenergy** (`/sigenergy`): read-only. Stop the old Sigenergy plugin first (one Modbus client). Enter host, port, inverter slave id, optional wallbox slave id, poll interval. Energy settings fill in once from its entities.
- **Ecowitt** (`/ecowitt`): in WSView Plus, gateway, Customized: protocol Ecowitt, server = the HCU address shown on the page, path `/data/report/`, port 8820, interval 60 s. No key; any device in the home network can send values (the station cannot log in). The first push appears on the page after about a minute.
- **Shelly** (`/shelly`): add devices one by one; stored passwords are plain text in SQLite. Relay and shutter commands are now possible (through the Arbiter only): do not link a shutter to a rule before you tried it by hand once with the real shutter clear (`docs/OWNER-NOTES.md`, "Shelly writes").
- **Backups** (`/system`): scheduled backups default to 03:15 home time, config only, 14 days. Run one manual backup, then test a restore on a copy (local Mac with the fake HCU or a second data folder), not on the live HCU first. Restore applies at the next boot; automatic self-restart (`RESTORE_SELF_RESTART=1`, `process.execve`) is unverified on the HCU.
- **Language**: the module starts in German (admin and phone app). Change it with the language selector in the admin left rail; each phone user can override it on the Account sheet. English is the second language.
- **SMB copy** (`/system`, card "Kopie auf ein Netzlaufwerk"): off by default. Fill in server, share, user name, password, optional domain and the folder on the share, then "Speichern und testen". Test connects, writes and deletes a small probe file and lists the folder. After each scheduled or manual backup **without secrets** the archive is copied; backups with secrets are never uploaded. The folder must exist and be writable for that user. The result shows on the card and as an Overview alert on failure. Unverified on the HCU: `smbclient` inside the container reaching your NAS (SMB3), and the share password is stored in plain text in SQLite (redacted from backups).
- **TLS for the user app**: open `/tls` (System > HTTPS fuer die App), enter the HCU LAN IP, Create certificate, restart the plugin (HCUweb: stop and start; `RESTORE_SELF_RESTART=1` enables the button), then on each phone download and install the CA, switch on full trust, compare the SHA-256 and delete and reinstall the Home Screen app (https://<IP>:8821 is a new origin; sign in again, turn notifications on again, sign out and in because old HTTP tokens travelled in plain text, change Shortcuts and webhook URLs to https). Files by hand in `DATA_DIR/tls/` still work. Could not verify: `openssl` can be executed in the HCU container, iOS honours the CA's name constraints (if it rejects them the owner may drop the extension; deleting the CA key stays the main protection), Safari installs a profile downloaded from an http URL with `Content-Disposition: attachment` (try AirDrop if not), the commands behave the same on Alpine OpenSSL 3 as on the macOS LibreSSL used by the tests.
- **External user port (optional, no VPN; never run on a real router or HCU)**: needs the admin password on, a certificate with a DNS name in `tls/` and a password per user (admin routes, UI later). Router (FRITZ!Box): Internet > Permit Access > Port sharing: TCP 9821 -> HCU, port 9821, IPv4 only. Never forward 8820 or 8821, no Exposed Host, no UPnP. Check from mobile data: the name list is absent, a wrong password gives "Sign-in failed", the admin page is not reachable, and the log shows `AC-AUTH` lines. Unverified: the peer address seen behind the HCU container's port mapping (if it is always the gateway, bans hit everybody).
- **Cloudflare tunnel (optional, off by default; no port forward needed; never run on a real HCU)**: Cloudflare reads all app traffic. Prerequisites: admin password on, `/tls` has the Cloudflare key (Zone: Zone: Read, Zone: DNS: Edit) and the name, a name for the tunnel that is not used by Dynamic address.
  1. Cloudflare dashboard > My Profile > API Tokens > Create custom token: Account > Cloudflare Tunnel > Edit, restricted to the one account. Copy it.
  2. `/external` card "Cloudflare-Tunnel": check the name (default: the `/tls` name, e.g. `ext.example.test`), paste the token into the password field, "Tunnel anlegen". The token is not stored.
  3. Delete that API token at Cloudflare now.
  4. Cloudflare DNS: delete an existing A record of that name (and turn Dynamic address off for it), add `CNAME <name> -> <tunnelId>.cfargotunnel.com`, Proxied (orange cloud). The card shows the exact values; "Jetzt prüfen" reads the record.
  5. Tick "Tunnel einschalten", Speichern (from a computer on the home network, not on the HCU itself). State goes starting, connecting, connected.
  6. Verify from mobile data: `https://<name>/` shows the app sign-in; the admin page is not reachable; the sign-in log on `/external` shows port 443 and the real client address; unlocking needs Face ID.
  7. Remove the router port forward for 9821 if it was only used for this; never forward 8820 or 8821. Turn on 2FA on the Cloudflare account.
  8. Once a year: rebuild the image with the current `cloudflared` pin (`docs/architecture.md`).
- **Face ID for a person who is away (optional, never run on a phone)**: `/panels` users list > the person's external-access fold: tick "Mit Face ID von unterwegs anmelden", "Face-ID-Code erzeugen", read the code to the person (shown once, valid 10 minutes, 5 tries). The person signs in from outside, opens Account, enters a device name, the code and the PIN. Check the device list in the same fold (shows host and "von außen"). Through the Cloudflare tunnel this works only with `enrolViaTunnel` ticked on `/external` (off by default: Cloudflare sees code and PIN); prefer the direct port or do it at home.
- **Siri / Shortcuts**: create an API token on the Account sheet (scope `trigger` for webhooks and scenes). Whether Shortcuts accepts plain-HTTP LAN URLs is unverified; test once. Do not port-forward; use the router's VPN (WireGuard on the FRITZ!Box) and open the same LAN address as at home, `http://<HCU-IP>:8821/`; check from mobile data over the VPN that the app loads, the PIN login works and the admin page needs its password.

- **Web Push** (`/push`, user app Account sheet): needs HTTPS on the user port with a certificate the phone trusts (created on `/tls`; over the VPN with plain HTTP, Home Screen install and push do not work). Check the HCU container reaches the push hosts on 443 (fcm.googleapis.com, web.push.apple.com, updates.push.services.mozilla.com) and that its clock is correct (VAPID `exp`). Per platform: Android Chrome (enable, Send test, tap opens the app, sign out removes the device), iPhone/iPad installed app on iOS 16.4+ (permission prompt from the button, test, tap focuses the app), desktop browser. Unverified: Apple accepting `mailto:...invalid` as VAPID subject (set a real address under `/push` if rejected).

## Step 7b: sandbox self-check and Sigenergy as a module (optional, off by default, never run on a real HCU)

The built-in Sigenergy code runs in the main program by default. `/integrations` (Geräte > Erweitert > Integrationen) can run it in a sandboxed child process instead. Do this only after the self-check passes on the HCU itself. Nothing is installed or uploaded; the switch is hot and reversible.

1. Open `/integrations`, card "Sicherheitsprüfung", press "Prüfung starten". It must show "Bestanden": Node is 22.15 or newer (the `--permission` flag exists), the token file and data folder are not readable, starting programs, worker threads and writing files are blocked, `getBuiltinModule` is gone, a memory limit is set, stopping from outside works. If it fails or says the flag is missing, leave Sigenergy in the main program.
2. Note the parent user: when the plugin runs as root the child must run unprivileged ("Läuft ohne Administratorrechte" shown). If the plugin is not root, that line is "nicht zutreffend": note it.
3. "Beenden von außen funktioniert" and "Niedrige Priorität gesetzt" must be yes.
4. Switch Sigenergy to "Als Modul" (stop the old Sigenergy plugin first, one Modbus client). Check memory per module on the page (expect about 30-40 MB) and the total memory of the container.
5. Leave it a day: values on `/history` equal what the in-process code gave (same entities), and the counter "Abstürze / Regelverstöße" stays at 0 / 0. Any rule violation means a write frame was attempted: switch back and report it.
6. After a plugin restart or a restore (self-restart), `ps` inside the container shows no leftover `runner.js` process.
7. Roll back at any time: switch back to "Im Hauptprogramm (Standard)" (hot), or downgrade the plugin (an older version ignores the `modules` setting). A module that fails five times in 10 minutes falls back by itself (the log shows "Integration sigenergy: zu viele Fehler").

Shelly can also run as a module (same page, row "Shelly"): switch it only after steps 1 to 5 above for Sigenergy passed. It is the first module with writes (relay on/off, shutter position, only from the Arbiter; a rule violation counter above 0 means the `shelly-rpc` guard dropped a request: switch back and report). Real-device write checks: `docs/OWNER-NOTES.md`, "Shelly writes". Uploading modules is not built.

## Step 7c: own module packages (uploads; optional, off by default, never run on a real HCU)

Only after Step 7b passed on the HCU itself and you accept the residual risks in `docs/modules.md` (Node 22 has no network permission; a hash proves "same file", not "good file"). Packages are unsigned: you trust the code you approve.

1. The admin password is on (uploads refuse to turn on without it) and the self-check on `/integrations` shows "Bestanden" for the Node version that runs on the HCU.
2. On `/integrations`, card "Eigene Modul-Pakete einspielen", tick "Eigene Modul-Pakete zulassen" and press "Übernehmen". It is off by default; do not switch it on as a side effect of anything else.
3. From a computer or phone on the home network (not the HCU itself, no proxy, no tunnel, no port forward) pick the package file (`node lib/modules/package.js pack <folder> out.json`) and press "Paket einspielen". Nothing runs yet.
4. Read the permission screen: sha256 (compare it with the one the author gives you), reads, writes, hosts and ports, secrets. Only then press "Freigeben und einschalten".
5. Enter the module's settings on `/integrations/<id>`. Check memory per module (about 30-40 MB) and that "Abstürze / Regelverstöße" stays at 0 / 0.
6. While an uploaded module runs, 8820/8821 refuse requests from the HCU itself; use another device. `/health` stays.
7. Checks that must hold: switching the admin password off stops the module within about 5 seconds and it stays off; switching the uploads switch off does the same; after a restore it is disabled and needs an explicit enable; "Entfernen" deletes its files and its saved settings (secrets included) after a confirm.
8. Roll back: "Ausschalten" or "Entfernen", or "Zurück zur früheren Version". Downgrading the plugin leaves the files in `DATA_DIR/modules/` unused.

## Step 8: rollback / uninstall

1. Remove the plugin in HCUweb. The HCU and its devices are unaffected; the module never created HCU devices (publishing to the HCU is not built).
2. Delete the diagnostic client (`de.lueckel.advanced-controller.diag`) in HCUweb or the app if it still exists.
3. Restart any old plugins you stopped (especially Sigenergy), restore the Ecowitt console target if you changed it.
4. Data lives in `DATA_DIR` (default `/data` inside the container): `advanced-controller.db`, `timeseries.db`, `backups/`, `restore-staged/`, `tls/`, `capture.ndjson`. Where that folder is persisted on the HCU, and whether it survives uninstall, was not verified. Download a backup from `/system` before removing.
5. A failed restore rolls back automatically; the previous files are kept in a `pre-restore-*` folder in the data folder.

## Things I could not verify from code

- Two ports from one plugin reachable from the LAN.
- arm64 build and installation on the HCU (`build.sh` and `build.sh --check` never run).
- Echo timing of real Homematic events (windows are guesses).
- Outbound HTTPS from the HCU container (Forecast, ntfy, SMTP, Web Push services).
- Web Push on real devices (FCM, Apple, Mozilla accepting our VAPID JWT and encrypted bodies; iOS behaviour of the service worker).
- `process.execve` self-restart on the HCU (`RESTORE_SELF_RESTART=1`).
- Apple Shortcuts over plain HTTP.
- scrypt login latency on the HCU CPU.
- Event-loop lag of the cold rules pass on the HCU CPU.
- How to set environment variables for a plugin on the HCU, and where `/data` is persisted.
- Memory and CPU footprint compared to the old plugins together.
