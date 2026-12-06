# Shipping Packet: Advanced Controller 0.2.14 (2026-11-29)

Scope: code added or changed since 0.2.10 (no git, so scope = named areas): lighting (triggers, scenes, wizard), message inbox, automation buttons with Face ID, external user port 9821 (sign-in, ban, attack log, /external), rule hints, icons, UI rework pages. Nothing ran against a real HCU, router or phone; all verification is against fakes plus static review.

## Documentation inventory
| Doc | Status |
|---|---|
| architecture, flows, permissions, variables, cron, emails, automation, tests, OWNER-NOTES, README, INSTALL-CHECKLIST | present; counts and stale statements corrected in this pass (migrations 18, 151 scripts, /external page, auth_log exposure, hue pairing, webhook-unlock wording, inbox built) |
| CLAUDE.md | updated: external user port 9821 is the one owner-approved inbound exception (user app only, off by default, admin password required, forward only while "Zugang von außen" is on, never 8820/8821) |

## Test coverage
151 scripts, all in the chain (chain-test guards). New this round: ext-guard, user-devices, external-server, external-routes, app-external, required-choice, lighting-page, lighting-guard, ship-check, device-write-guard. Previously unpinned hard rules now covered: LAN-only guard over HTTP, forged X-Forwarded-For ignored, scrypt in-flight cap, external guest deny, inbox isolation, static guard against direct device writes (rule 4; reviewed exception: `connector.sendUserMessage` sends an HCU notification, not a device command). Remaining gaps: see backlog.

## Correctness summary (agent review, hand-verified where noted)
- Fixed: external device removal/PIN-failure/forget did not end the device's sessions; open SSE streams outlived fixed expiry and the admin-password gate (two reviewers agreed). Sessions now carry device_id (migration 18); hub closes at expiry and when the admin password is off.
- Fixed: queued lighting commands could reach the Arbiter after live→dry or delete (job re-checks area and live).
- Fixed: lighting look errors had no field (wizard jumped to the wrong step).
- Fixed: phone app reloaded the model twice per publish.
- Fixed: concurrent external listener apply() could disagree with its status; settings tweaks no longer drop connections.
- Verified well built: lock is a read-only trigger only, never a lamp (four layers); dry run default; level-triggered lighting with seeding on restart; uniform 401 and equal-cost dummy hash; inbox per-user scoping.

## Security summary
No Critical/High. Medium: (1) transitive unlock via variables on the external port — fixed (scene/automation counts as unlocking when it writes a variable an unlocking rule reads, to a fixpoint; external only); (2) session/device revocation — fixed (see above). Low: global brake could be held on by device-less PIN failures — fixed (not counted); password single factor with only a global ceiling — open (denylist/escalation in backlog); no per-address connection cap on the external listener — open. Route table proof: the external server serves only /health, exact-name PWA files and /api/v1/app/*; admin routes exist only in the admin server. Not verified: Docker/HCU port mapping and client-IP preservation, FRITZ!Box forward, DS-Lite, real certificate chain, cookies and Face ID in a real browser, npm audit.

## Performance summary
No blocker. Fixed: auth_log bounded at insert (20000 rows, trimmed every 500 inserts) plus (event, ts) index; single model reload. Open (backlog): rules list validates every rule twice (cache per rule), rule lookups per scene tile (use cached list), admin picker sort cost (Collator, Map), climate SSE payload per client, per-request settings re-read (cache), lighting areas() cloned per tick. All estimates are unmeasured.

## Independent review
Not run: no model from a different family is available in this environment. Not "run clean". All four passes ran on the same model family; findings were checked against code before fixing.

## Launch blockers
None open in code. Before relying on the external port: verify on the real HCU that 9821 is published and client IPs are preserved (otherwise one ban hits everyone), set an ACME/DNS certificate with a DNS name, forward only TCP 9821, keep the admin password on, test enrolment and PIN login on the installed PWA, test a lost-phone revoke.

## Recommended next actions
1. Install 0.2.14 on the HCU, restart the plugin, delete the 5 "Tastenlauscher" accesses.
2. Walk through the external port enrolment on a test phone before opening the router.
3. Backlog: per-address connection cap, IPv6 /64 keying, common-password denylist and escalating global block, rules-list caching, picker performance.
4. Cleanup (needs approval): about 2,400 `ac-*` temp dirs in the system temp directory.
