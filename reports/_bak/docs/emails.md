# Notifications: email and push

Senders: the rules engine (`lib/rules/actions.js`), the admin test mail (`lib/web/channelsRoutes.js`) and the scheduled summaries (`lib/history/mailReports.js`), all through `lib/core/notify.js`. There are no transactional templates, no queue and no retry.

| Channel | Trigger | Path | Config |
|---|---|---|---|
| Email | rule action `email` (`to`, `subject`, `body`) | `Notify.email` -> `homematic-tools` `smtp.sendMail` (html and text both set to the body) | settings `notify.smtp` (host, port, secure, user, pass, from) |
| Push | rule action `push` (recipient user or group, title, body) | `Notify.push` -> one `fetch POST <serverUrl>/<ntfy key>` per recipient, header `Title`; a HTTP error status (`ok:false`) counts as failed delivery | `notify.push.serverUrl` (default `https://ntfy.sh`), table `push_users` (key), `push_groups` |
| Web Push | rule action `push` to a recipient linked to an app user (`push_users.user_id`) with at least one registered device, plus built-in alerts (below) | `Notify.push` -> `WebPush.sendToUser` -> one encrypted POST per device (RFC 8291 `aes128gcm`, VAPID RFC 8292); a linked recipient without devices, or whose devices all fail, falls back to ntfy when it has a key | setting `webpush` (`subject`, `hosts`, `hcuOfflineMin`, keys), table `push_subscriptions` |
| HCU message | rule action `message` with `userMessage` | `connector.sendUserMessage` | none |

- Templating: only `{{key}}` placeholders replaced by a current entity/variable value (`fillPlaceholders`), plus `{{trigger.value}}` / `{{trigger.<attr>}}` for the entity that fired the rule (`?` when there is none). Trigger attrs are unescaped too, same risk as `{{entity.attr}}`. No escaping: `body` is sent as HTML to SMTP, so a placeholder value that contains markup (for example a variable set from a webhook reply) lands unescaped in the mail. Rule authors are admins, but variable values can come from other rules.
- Recipients: free-text `to` set by whoever edits the rule (admin). No allowlist.
- Retry/backoff: none. A failed email throws; the action is logged as error in `rule_log` ("Aktion fehlgeschlagen") and the remaining actions still run. A push with at least one delivered recipient counts as sent; per-recipient failures are returned in `failures` but only `sent/total` reaches the log.
- Restart safety: `message`, `push`, `email` are `sends: true` and are skipped on the post-restart pass and on the first value of a trigger entity since start.
- Failure visibility: `/rules` log, plugin log. No bounce handling, no delivery status.
- Admin page `/channels` ("E-Mail und ntfy"): ntfy server, recipients (key masked as `hasKey`, blank keeps it, a server change needs `push.clearKeys: true` and blanks all keys), recipient groups (`event:*` read-only), SMTP form with provider presets (`GET /api/v1/notify/smtp-providers`). Test sends are admin-triggered only: `POST /api/v1/notify/smtp/test` (no body: log in with the stored settings, nothing sent; `{to}`: one fixed test mail to one address, no CR/LF, max 200 chars; failure 502 `smtp.failed`, password scrubbed from the text), `POST /api/v1/push-users/:id/test` (404 unknown, 409 neither key nor device; answers `{sent,total}`). Changing `smtp.host` or `smtp.port` needs the password in the same request (400 `smtp.reentry`). The settings PUT also checks `smtp.provider`, `secure`, and 200 characters for `from`/`user`.
- AI: `email` actions are denied in AI drafts (`policy.js`); push is allowed (length-capped).
- Secrets: SMTP password and ntfy keys are plain text in SQLite, masked in API responses (`hasPass`, `hasKey`), redacted from backups (`variables.md`).
- Privacy: push and email leave the LAN. Content is rule-author controlled.

## Mail reports (daily / weekly summary, opt-in)

Settings key `mailReports` (off by default: `enabled:false`; not the `reports` aggregates connector). Fields: `to` (one address), `at` (HH:MM home time), `daily`, `weekly` + `weekday` (0 = Sunday), `energy`, `heating`. Daily covers the previous local day, weekly the 7 local days ending yesterday. Content: energy totals (from `energyToday`, one call per day; "not set up" / "history off" lines instead of numbers) and per heating zone name, status text and min/avg/max temperature; Climate in dry run adds "Testmodus: es wurde nichts geschaltet". No entity ids, rule ids, PINs or secrets. The plain-text body is also sent as HTML inside `<pre>` after `esc()`, so a zone name cannot inject markup.

The recipient is only the stored `to`. `POST /api/v1/mail-reports/test` accepts exactly `{kind}` (any other key, including `to`, is a 400) and works while disabled; the subject gets a test prefix. `GET /api/v1/mail-reports/preview?kind=` sends nothing. A failed send is logged as `mailreports.failed` (no error text in the log) and the scrubbed message is kept in `mailReports.last.error`.

## Web Push (built, unverified on real devices and the HCU)

- Prerequisites: HTTPS on the user port (create the certificate on `/tls`, restart the plugin), the phone trusts the CA of that certificate, the Home Screen app is reinstalled from the https address (new origin), and iOS 16.4 or newer for iPhone/iPad.

- Recipients: rule `push` actions still point at `push_users` and `push_groups`. The first time an app user subscribes or opts in, a linked `push_users` row (key empty) is created. An admin can link an existing ntfy recipient with `PUT /api/v1/push-users/:id {userId}`. Guests and API tokens get nothing.
- Events (admin page `/push`, app account sheet): each event has the group `event:<key>`, created on first opt-in or template; opting in adds the user's linked recipient to it, so ntfy fallback and admin-added members work unchanged.

| Event key | Label | Roles | Source |
|---|---|---|---|
| `door.unlocked` | Door unlocked | admin, user | rule template (lock, disabled until reviewed) |
| `window.openHeating` | Window open while heating | admin, user | rule template (contact + setpoint, disabled) |
| `appliance.finished` | Appliance finished | admin, user | rule template (appliance, disabled) |
| `weather.warning` | Weather warning | admin, user | rule template (an alarm entity `warning.heat/frost/storm/stale`, disabled, 30 minute cooldown; created from the Warnings page) |
| `climate.problem` | Climate problem | admin, user | built-in alert (zone enters `HCU not reachable` or `unavailable`) |
| `backup.failed` | Backup failed | admin | built-in alert (scheduled backup failed; also fires when the copy to the network drive failed, with its own title "Copy to the network share failed" and a generic body) |
| `battery.low` | Battery low | admin | built-in alert from the alerts centre (a `battery` entity turns true; one push per appearance, name and room only; the 30 minute cooldown applies per key) |
| `hcu.offline` | Home controller offline | admin | built-in alert (no HCU connection for `hcuOfflineMin`, default 15) |
| `tls.problem` | HTTPS certificate problem | admin | built-in alert from the certificate renewal timer: automatic Let's Encrypt renewal failed, or fewer than 10 days are left (at most once a day). Generic title and body, no host name, no key (`notify.tls.problem.*`) |
| `ai.insights` | AI weekly insights ready | admin | built-in alert after a weekly AI insights run when `ai.insightsPush` is on; title "Weekly insights ready", generic body with no summary text (the push server is a third party); admins only, like `backup.failed` |

- Templates are created through `POST /api/v1/webpush/templates/:key` and are always saved disabled (safety rule 3); the admin reviews and enables them on `/rules`. A template whose group has no members logs "No recipient left" on each firing (existing behaviour).
- Failure handling: per device `last_error` (`timeout`, `network error`, `HTTP <status>`, `host not allowed`, `bad keys`); HTTP 404 and 410 delete the subscription; no queue and no retry. Limits (in memory, reset on restart): 30 sends per user per hour, 10 subscribe calls and 3 test sends per user per minute, 30 minutes cooldown per built-in alert key. Device cap 10 per user.
- Lifetime: a subscription lives as long as the session that created it (`user.revoked`: logout, PIN change or reset, user delete, demotion to guest, expiry). The app re-registers after the next login when permission is granted and the browser still has a subscription; signing out in the app also removes this device's subscription.
- Payload: plain text title and body (control characters stripped, 3000 bytes at most), a tag (rule hash or event key, no ids) and an in-app route. Lock PINs from `hm.lockPins` are scrubbed defensively. The push service sees ciphertext, size and timing only.
- Outbound: only to the allowlisted hosts (default fcm.googleapis.com, *.push.apple.com, updates.push.services.mozilla.com, *.notify.windows.com), https on port 443, no redirects, 10 s timeout, response bodies never read. Checked at subscribe and again at send time.

Notification language (G6b): every built-in notification title and body is a catalogue entry `notify.<event>.title` / `.body` (plus variants such as `.bodyNoRoom`), built with `eventMsg()` in `lib/core/notify.js`. A push user linked to an app user gets that user's language (`users.lang`, else the household's); an ntfy-only recipient gets the household language. Titles with non-ASCII characters are sent as RFC 2047 `=?UTF-8?B?...?=` ntfy headers. Texts carry names (zone, device, room) only, never ids, PINs or tokens (`test/notify-text-test.js` searches for them). Rule-template names and bodies (`notify.tpl.*`) and the admin test push use the household language, because a rule's push action has one fixed text. Email subjects and bodies are written by the rule author; the server adds none. Known gap: push action texts typed in rules stay as typed.
