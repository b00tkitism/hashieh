# BetterAFFiNE handoff — 22 December 2026

## Start here: pending-review UI checkpoint, not release acceptance

This section supersedes all historical status, blocker, process and commit-count
statements below. The full requested goal remains active: finish this handoff,
repeat review/fix/hardening, and qualify the complete plugin platform, AI,
upgrades and release operations. No claim of complete release acceptance is made.

### Publication and working copies

- The user requests all current work pushed and the newest handoff. They explicitly
  no longer require a particular commit count. Append normal commits to existing
  `ext-sdk-ai-candidate` and `sdk-ai-candidate`; never force-push or rewrite history.
- Fork: `/dev/shm/ba-ai/affine`, personal remote `hashieh`, repository
  `b00tkitism/hashieh`. Never push to upstream `origin`.
- SDK/plugins/evidence: `/dev/shm/ba-ai/extensions`, remote `origin`, repository
  `b00tkitism/hashieh-extensions`. Publish the SDK first and pin that exact revision
  in the fork's `.github/workflows/extensions.yml`.
- Durable workspace: `/home/null/projects/betteraffine`; its root is not a Git
  repository. The original `affine`, `extensions` and `affine-pr` checkouts remain
  baseline worktrees, not the current development copies.
- Upgrade comparison: `/dev/shm/ba-ai-upgrade.VGeBCx70/latest-source`, upstream
  `75496a57da74114dd7f56b5d783bfd2df2f10b8c`. Its staged overlay is intentional;
  do not reset it. All 40 product files in the latest source snapshot match the
  original-base candidate byte for byte.
- The pre-publication source snapshot is
  `verification/ai/source-20261222T173535Z.tar.gz`, over fork
  `3dd98c05dc1f04969d5330abf16ddc108459f173`, with SHA-256
  `ecad24d4375d15b975eaeb05dbd9e54c5026dfbde247e7e0e820ca6868705a62`.
  It contains 40 product files, not documentation or the later SDK pin update.
  The archive stays local; its JSON and per-file manifest accompany the SDK evidence.

### Implemented and verified

- The supplied community verification input fixes the missing native build input.
  Normal verification validates the unchanged signed community baseline and enables
  BYOK. No entitlement bypass, forged grant or purchase is required by the evidence.
- `candidate-ai-roundtrip-02.log` passes a real browser prompt, live DeepSeek
  streaming, approved Blockindex tool discovery/invocation and the rendered result.
  This is actual model-to-plugin execution, not just a connection probe.
- Plugin availability fixes resolve server services from the correct scope and
  check the authorized native plugin route without requiring cloud model choices.
  The live Flashcards denial/no-mutation path passes; successful Flashcards
  generation/review/save is still unqualified.
- The pending-request store, immutable owner binding, workspace-wide capture,
  stable request identity, explicit review/send/discard/export UI and isolated
  runtime send are implemented on both source bases. The composer no longer
  automatically adopts or sends external requests. Saved requests survive reload
  without overwriting unrelated typed drafts or selected sources.
- Review/send claims the exact stored revision. Never-accepted attempts are
  released; persisted messages acknowledge their own original inbox; uncertain
  accepted attempts remain retained/exportable and never auto-replay.
- Review found and fixed provider-handoff loss, cross-binding preparation limits
  and narrow-screen action-row overlap. Earlier notification/teardown fixes remain.
- Final `pending-ui-full-01.log` and `upgraded-pending-ui-full-01.log` each pass
  **938 tests / 45 files**. These are AI/mobile/native-file suites, not every test
  in the monorepo. Core source typechecks pass on both bases; changed-file lint
  passes. `pending-ui-host-tests-01.log` passes **267 host tests** and
  `pending-ui-harness-tests-02.log` passes **42 harness tests**. Prior SDK checks
  pass **162 tests** and SDK typechecks; distinguish their revision from new runs.
- `pending-review-browser-03.log` passes Chromium 145.0.7632.6 and WebKit 26.0:
  actual IndexedDB, cross-tab ownership/claims, exact retained sources, real review
  controls, explicit send, persisted removal, uncertainty retention and zero page
  errors. These newest UI runs use **synthetic chat transport**, not a live server
  or another paid DeepSeek request. The compiled fixture SHA-256 is
  `050c38c21b9272f906582a8b6cb90daa11cbf5340bc60c01a548b299bfeb65b5`.
- Failed browser runs remain evidence: run 01 exposed a harness field mismatch
  and product layout overlap; run 02 passed Chromium but blocked WebKit's local
  blob-image requests. The final harness permits only same-origin blob images;
  unrelated network requests remain blocked. No TLS or authorization check was
  disabled to make the test pass.

### Immediate unfinished work

1. **Failed admission recovery:** if persistence fails, the original request still
   depends on a 30-second volatile channel. UI Retry currently refreshes stored
   records; it does not retry saving the failed original payload. Add explicit
   retry/export, owner-scoped detached payload retention and clear memory-only
   versus durable status. Bound resources and provide producer backpressure at
   capacity; merely removing expiry or keeping EditorHost objects is not a fix.
2. **Uncertain delivery:** add explicit reconciliation and server-side request
   idempotency before offering safe retry of an unknown server outcome.
3. **Complete recovery:** finish source permission/availability checks, scope,
   focus, tags, collections, arbitrary attachment bytes, owner transfer and
   eviction handling. Attachment references alone are not file backups.
4. **Append-only upgrade tooling:** `plugin-host/upgrade.py` and the extension
   workflow still assume exactly three commits and use `HEAD~3`. The user has
   waived commit count; the helper must discover/pin the real upstream base and
   replay the complete series without weakening conflict checks. This checkpoint
   is not upgrade-CI acceptance. Do not run `assemble-checkpoint.py` to rewrite
   the published candidate. Preserve architectural host/core/SDK boundaries.
5. Continue every AI, SDK, client, collaboration, accessibility, performance,
   backup, rollback and release gate in sections 4–7 below. Rebuild all final
   clients and backend together; no frontend may depend on an unshipped backend.

No renderer was rebuilt for the new pending-review UI: web remains aiwork046,
mobile aiwork044, Android/Electron aiwork029. Upgraded-source unit/type checks
are not upgraded-browser or native-app qualification. Rust regression source
exists but the Rust unit regression has not been run. Physical Android and native
Windows/macOS coverage remain unavailable/unqualified.

### Safe resumption

- Read `verification/ai/PENDING-INBOX.md`, `BROWSER-ROUNDTRIP.md`,
  `PLUGIN-AVAILABILITY.md` and `GENERATION-LIMITS.md` in the external SDK checkout.
  Local `verification/ai/PLAN.md` retains the longer historical investigation.
- Use Node 22.24.0: `export PATH=/tmp/opencode/ba-ai-runtime-v1:$PATH`.
  Recheck process handles before reusing or restarting any test. All recorded
  pending-UI, core, host and browser qualification runners are terminal.
- The previous DeepSeek ledger records 500 reserved cents / 45 request slots,
  not a confirmed $5 invoice. The user now permits more DeepSeek use if needed,
  but has not specified a new total ceiling. Reconcile reservations and establish
  the spending limit before additional paid runs; do not reset the ledger.
  No paid request is needed to continue the remaining local implementation.
- Do not touch Cortex, production, DNS, SSL, Nginx Proxy Manager, global trust,
  signing credentials, historical downloads or unrelated resources. No deployment
  is authorized by the push request. Production remains the previous V11 release;
  it was not requalified or changed during this publication task.
- Keep keys, cookies, database dumps, private state and compiled artifacts out of
  Git. Selected synthetic test evidence and reproduction code belong in the SDK
  repository. This handoff is a development checkpoint, not an accepted release.

## Historical continuation: pending-request foundation before UI integration

The separate durable request store, immutable owner-bound `AIDraft.pending`
facade and isolated runtime send mode are implemented on both original and
upgraded sources. Storage retains exact text, context and image bytes; claims
are atomic across tabs; uncertain attempts survive reload; acknowledged payloads
become bounded receipts with a durable replay floor. It does not replace or
migrate the existing draft database. Full details and remaining integration are
in `verification/ai/PENDING-INBOX.md`.

The first review passes 277 targeted tests. A further review reproduces three
reentrant notification/teardown defects, fixes them, and passes all 95 storage/
draft tests. Strict changed-file lint and formatting pass. The original-base
browser fixture passes actual Chromium/WebKit IndexedDB reopen, exact images,
cross-tab notification/claim races, account isolation and receipt replay checks,
with unchanged typed drafts and zero page errors. This is not a pending-message
UI or live-provider acceptance test. Final original and upgraded AI/mobile/native-
file regression suites each pass **923 tests / 44 files**, with core source
typechecks passing on both. All 267 host tests, 162 SDK tests, SDK typechecks and
39 harness tests also pass. All runners are terminal; browser fixtures are closed.

**Still next:** wire stable request IDs/timestamps through creation and transfer,
persist before consuming external send events, remove the external-send path's
mutation of unrelated composer context, provide explicit accessible review, then
claim/send/acknowledge through the isolated runtime path. Preserve uncertain
outcomes rather than silently retrying. Until that is integrated and exercised
through the actual chat UI, the pending-send data-loss issue remains open.

Current durable source is `verification/ai/source-20261222T171749Z.tar.gz`,
24 unpublished product files over `3dd98c05dc1f04969d5330abf16ddc108459f173`,
SHA-256 `837a271edc71bd6e48ea5e9a841342cdf5d7449e1ca4026ad047da1062846510`.
The per-file manifest matches both source trees. No client renderer was rebuilt:
web remains aiwork046, mobile aiwork044, Android/Electron aiwork029. No additional
provider calls, commit, push, deployment, DNS/SSL change or Cortex operation.
The full goal and all release gates below remain active; the $5 ledger remains
fully reserved, not an assertion that $5 was invoiced.

## Latest continuation: real browser AI/plugin round trip passes

The supplied community verification input successfully repairs the native build.
The ordinary resolver validates the unchanged signed community baseline, grants
BYOK and restores the declared quotas. The actual candidate HTTP server and
browser now expose unlocked BYOK settings without grants or verification changes.
No purchase is established as necessary. Production, DNS/SSL and Cortex remain
untouched. The real browser now completes DeepSeek streaming, approved Block index
tool discovery/invocation and the rendered final answer. This update supersedes
the older missing-input blocker below; it does not certify the full release.

- Active native addon: `/tmp/opencode/ba-ai-runtime-v1/server-native-ai-limits-20261222.node`,
  SHA-256 `a343ec46d7d014af280decf4cdb8c0c5393bcbdb2f173a14df1ea31ffa1e851c`.
  Normal baseline validation and all 64 prompt-export checks pass. The original
  candidate binding and harness pin now select this addon; older addons remain.
- Evidence: `community-native-build-complete-01.log`,
  `community-native-baseline-01.log`, `community-native-prompts-01.log` and
  `candidate-byok-live-01.log` under `verification/ai/`. The browser settings
  screenshot was visually inspected: Add key is available, no locked panel.
- The isolated frontend/catalog now uses localhost HTTPS with certificate trust
  limited to a disposable Chromium process. Two harness tests pass. No production
  certificate, DNS entry or system trust store was changed.
- Browser runs 01–03 fail on UI locator details before any provider call, not on
  entitlement. **Run 04 passes** real UI key entry, DeepSeek chat/tool-calling
  probes, encrypted profile save and consented Block index plugin installation
  from the actual HTTPS catalog. Quotas are ten members/100 GiB, with zero page
  errors and no entitlement grants. All owned browser/server/database fixtures
  are stopped and cleaned up. Streaming and model/plugin invocation remain open;
  a successful connection test or plugin installation is not that round trip.
  **Later run `candidate-ai-roundtrip-02.log` passes the complete chat round trip**:
  actual UI prompt, real DeepSeek stream, both delegated plugin tools, a matching
  read-only backlink result and the visible final answer. The screenshot was
  inspected. See `verification/ai/BROWSER-ROUNDTRIP.md` for identities and limits.
- Six product files have new generation-limit changes beyond the published
  checkpoint: native config projection/test, Node config type, Copilot descriptor,
  capability runtime and its tests. The default remains null token cap/20 steps;
  configured caps cover chat/text/structured generation. All 14 capability tests,
  full server source typechecking and repository formatting pass. See
  `verification/ai/GENERATION-LIMITS.md`; actual native projection and live request
  limits now pass. These changes are not pushed.
- Generation-limit rebuild `w6yIK4xF` on builder149 completed with exit 0 in
  12m24s. The copied addon passes normal entitlement, all 64 prompt exports and
  actual `nodeOwnedJson()` generation-limit projection checks. Evidence:
  `generation-limits-{native-complete,baseline,prompts,native-projection}-01.log`.
  Both native builds are terminal; neither should be restarted.
- Browser round-trip run 01 is terminal exit 1 during server startup; no provider
  request was reserved. The new startup observer records safe phases and explicit
  timeout/exit codes, uses a five-minute absolute ceiling and preserves diagnostics
  only in the private fixture. All ten startup/guard/parser tests pass. A no-spend
  normal-server smoke test passes, and run 02 is terminal exit 0. Both owned test
  containers and all browser/server processes are stopped. The guard allowed two
  real native entries with 2048 output tokens/four steps each; no authentication,
  entitlements, tool results or provider responses were replaced.
- The six generation-limit source changes are ported to the upgraded base.
  Its 14 capability tests, 38 combined capability/boundary tests and full server
  source typecheck pass. The initial one-minute AVA run timed out during imports;
  the preserved failure is not counted as a pass. The five-minute run passes.
  Upgraded native build `/dev/shm/ba-ai-native.Cjoxejst` on builder149 completed
  with exit 0 in 14m49s. Its selected addon is
  `/tmp/opencode/ba-ai-runtime-v1/server-native-ai-upstream-limits-20261222.node`,
  SHA-256 `d1ef448c83910ae3598b1486eb59116aa1e0c88596b6b32501a66f13c985a4f1`.
  Baseline, 64 prompt exports and actual generation-limit projection pass.
  The first local inspection used an unsupported temporary filename extension;
  that failure is preserved and the corrected `.node` inspection passes.
- Flashcards' no-provider browser preflight passes real installation, slash-menu
  activation, source preview and discard without card/schedule changes. The live
  generation attempt then exposes two separate implementation bugs: the adapter
  looks up server-scoped services from a workspace scope, and plugin
  availability requires an available cloud model choice, but the normal native
  self-hosted route-options API deliberately returns no cloud choices. The UI
  reports unavailable before any generation dispatch. The failure is preserved;
  do not call plugin-initiated generation successful.
- A workspace-authorized native route-check endpoint and matching adapter fixes
  are implemented on both original and upgraded sources. Eight adapter tests and
  267 full host tests pass on each base; 27 backend tests and source typechecks also
  pass. Server-scoped services now resolve through the workspace's bound server,
  with a default-server fallback only for local workspaces and rebinding cancellation.
  Real HTTP checks pass anonymous rejection, invalid input, no-provider rejection,
  and BYOK availability with zero cloud choices and zero usage rows. See
  `verification/ai/PLUGIN-AVAILABILITY.md`. The web renderer is now `aiwork046`;
  mobile remains `aiwork044`, Android/Electron `aiwork029`. Browser budget-denial
  run 06 passes actual plugin availability, real plugin-stream submission and
  fail-closed rejection: no provider entry, usage, card, schedule or source mutation.
  Its screenshot is inspected. Positive Flashcards generation remains unqualified.
- Current unpublished product changes are durably archived in
  `verification/ai/source-20261222T170035Z.tar.gz` (13 files over the published
  checkpoint), SHA-256 `cc80b81099e6a2bfc418380ad469a8599ecc55a622f055213515dff3c28ccc4e`.
  All native builds, browser/server fixtures and local source checks are terminal.
  No new commit, push or deployment has occurred in this continuation.

The full release scope below remains open, including the durable pending-send
inbox, upgraded-base propagation, all client/SDK/CI/accessibility/performance and
backup/rollback gates. One passing chat/tool round trip is not the full AI failure
matrix or plugin-initiated generation acceptance. The private $5 ledger is now
500 reserved cents / 45 request slots;
this is a conservative reservation, not the actual invoice. Do not reset it.
The last 65-cent generation reservation was made before the Flashcards availability
failure; no generation dispatch was observed. It remains reserved. No further paid
provider request is authorized by the current ledger without audited reconciliation
or a new user budget. Continue no-provider testing and the remaining product work.

## Published checkpoint reference

This is a **development handoff, not release acceptance**. The user requested
publication of the current work and a handoff. Preserve the full requirements in
sections 2, 4, 5 and 6; the summary below does not narrow the goal.

- Fork checkout: `/dev/shm/ba-ai/affine`, branch `ext-sdk-ai-candidate`.
  Push destination is `b00tkitism/hashieh` via remote `hashieh`, never upstream
  `origin`. This branch was verified absent remotely before assembly; keep the
  original published `ext-sdk-ai` unchanged. The new checkpoint retains exactly
  three linear commits: host, core seams, distribution.
- SDK checkout: `/dev/shm/ba-ai/extensions`, branch `sdk-ai-candidate`, remote
  `origin` = `b00tkitism/hashieh-extensions`. Publish SDK first and pin that exact
  commit in the fork's `.github/workflows/extensions.yml`.
  This checkpoint pins **`e1bc2abe2c64eba65b96506f13ecc3c523a2c9d2`**. Its
  `verification/` directory contains all current harness source, selected test
  logs/manifests and the BYOK diagnosis; raw production diagnostics and private
  state are intentionally not published.
- Durable workspace: `/home/null/projects/betteraffine`. Its root is not a Git
  repository. This handoff is also included in the fork; verification source and
  evidence are preserved separately in the external SDK checkout. Original V11
  checkouts `affine/`, `extensions/` and closed-PR `affine-pr/` remain untouched.
- No production deployment, DNS/SSL change, auth/entitlement bypass or Cortex
  operation is authorized. Do not run the old promotion scripts. Keep the
  production/download services, permanent signer and all historical downloads.
- The interrupted native checks actually finished: original and upgraded addons
  were rejected (expected exit 1), official addon passed (exit 0). No candidate
  server, official inspection container or native qualification runner remains.

### Current verified state

- Product changes through reviewed selection recovery/send and ownership-safe
  routing match `source-20261222T134532Z.tar.gz`, SHA-256
  `117bea26b6ce347e478503953f54b777d8c885f58f5ef6ff216dcd1089e555a3`:
  71 fork files plus one SDK declaration relative to the prior published heads.
  Original and upgraded target suites each pass 867 tests / 42 files plus core
  types; source bytes were rechecked before checkpoint assembly.
- SDK typechecks and all 162 unit tests pass on the current declaration change
  (`handoff-sdk-checks-01.log`). The 21 handoff harness tests also pass. These are
  completed checks, not pending runners or substitute release qualification.
- Web/mobile are **aiwork044**. Mobile Chromium/WebKit reviewed recovery/send
  checks pass with mocked transport; this is not live-provider proof. Android
  and Electron remain **aiwork029** and require final rebuilding/requalification.
- Real candidate browser sign-in, workspace creation and BYOK settings work.
  Saving the existing DeepSeek key through browser GraphQL returns
  `ACTION_FORBIDDEN`; no model or AI-to-plugin round trip completed. Real plugin
  capability discovery returns generation 1, which is not plugin execution.
- Official native baseline is valid and grants free community BYOK. Our original
  and upgraded native builds lack `AFFINE_COMMUNITY_DEFAULT_PUBLIC_KEY` at build
  time and return `invalid_public_key`, zero quotas and BYOK false. No paid-license
  purchase is established as necessary. The official artifact exports only the
  commercial verification key, not the missing community input.
- Native build qualification is now wired into `verification/ai/build-native.sh`
  and `native-prompts.mjs`: missing community input stops before SSH/upload; a
  produced addon must validate its normal baseline/rights/quotas before promotion
  from the unverified filename. Build inputs are separately staged from supplied
  mode-0600 files; no keys are generated or signature checks changed. End-to-end
  compilation with the missing official input remains untested. All 21 current
  native/input/preflight and session-header safety tests pass.

### Resume priorities and blockers

1. **Live AI prerequisite:** obtain the officially supplied community verification
   build input through an upstream-supported channel. The signed default license
   already exists in source. Set `BA_NATIVE_COMMUNITY_KEY_FILE` to that owned
   mode-0600 input file; optional commercial verification input uses
   `BA_NATIVE_COMMERCIAL_KEY_FILE`. Use Node 22.24.0 and preserve the original
   trust/signature checks. Rebuild, require valid normal baseline, then test actual
   browser key entry/probe/save, streaming and a consented model/plugin round trip.
   Never substitute direct provider probes or capability discovery for this gate.
2. **Pending-send data loss:** not fixed yet. External requests can be consumed
   before busy/unavailable send returns. Implement a durable, owner-bound pending
   request inbox, separate from unrelated typed/selected drafts, with explicit
   review and acknowledgment. No inbox source work started in the interrupted turn.
3. Finish scope/focus/tag/collection/manual-file recovery, uncertain-save/response-
   loss idempotency, multi-tab/shared-document/canvas atomicity and convergence,
   owner transfer/eviction and the full negative permission/cancellation matrix.
4. Re-run every SDK/packed-consumer/upgrade/CI/client/native/accessibility/
   performance/migration/backup/rollback/acceptance gate below. The new commit
   identities and SDK pin require fresh CI. No release score or acceptance marker
   can be inferred from the targeted test counts.

DeepSeek credentials remain only under the existing private state directory, not
in Git. The unchanged ledger is **145 reserved cents / 29 requests** against the
user's **$5 maximum**; it is not the actual invoice. Do not reset the ledger,
re-request or print the key, or launch unbounded provider retries.

Useful local checks (from the durable workspace):

```bash
export PATH=/tmp/opencode/ba-ai-runtime-v1:$PATH
node --test verification/ai/native-baseline.test.mjs verification/ai/native-build-inputs.test.mjs verification/ai/native-build-preflight.test.mjs verification/ai/production-session-probe.test.mjs
node verification/ai/native-baseline.mjs /dev/shm/ba-ai/affine /tmp/opencode/ba-ai-runtime-v1/server-native-ai-history.node
```

The second command currently **must fail**, correctly rejecting the incomplete
native addon. Evidence: `native-baseline-{original,upgraded,official}-01.log`,
`candidate-byok-browser-06.log`, `candidate-byok-final-audit-01.log`,
`handoff-harness-tests-01.log` and `BYOK-DIAGNOSIS.md` under `verification/ai/`.
The old source verifier pins pre-checkpoint commit IDs; after assembly, verify
the archived runtime-file bytes independently rather than treating a changed
commit identity as a source regression. All historical checkpoints below are
superseded where this summary differs.

## Historical checkpoints and full requirements

**Latest continuation (official artifact comparison):** at the user's request,
downloaded matching official server `2026.12.21-canary.906`, digest
`716d687546aad0e7da352375ec5267f821e12100d6bcf2bc8b4bd434c9579886`, locally only.
Its ordinary native resolver validates the community baseline, grants BYOK and
returns ten seats/100 GiB without any paid user license. The only public key export
is `AFFINE_PRO_PUBLIC_KEY`, not the needed community verification key. No separate
key file was found in the bounded package listing. See
`verification/ai/official-native-public-api-02.log`; the first API probe retains a
package-path failure. No protected material decoded, no trust replacement, no
production change, and no official addon substituted into the fork. The requested
community-key copy/rebuild and full AI/plugin E2E are still incomplete.

Before that steering request, added standalone `native-baseline.mjs` and
`native-build-inputs.mjs` helpers plus tests under `verification/ai`; all 14 unit
tests pass (`native-build-guard-tests-01.log`). They are **not yet wired into**
`build-native.sh` or `native-prompts.mjs`, and no new native build was started.
Next validate the baseline helper against actual original/upgraded/official addons
and integrate fail-closed build qualification. These are harness-only changes;
the 71-file/one-SDK-file source snapshot and aiwork044 artifacts remain unchanged.

**Current continuation (22 December 2026, BYOK root cause established):**
our native artifacts lack the official community verification build input. Both
actual native addons return `invalid_public_key` for their default community
baseline, with zero quotas and BYOK false. The original builder's generated
`BUNDLED_COMMUNITY_PRESENT` is false. This is a build-input/packaging problem, not
proof of a paid-license requirement. Upstream's unchanged bundled community
license explicitly declares BYOK true, commercial false, ten seats and 100 GiB.

Upstream supplies `AFFINE_COMMUNITY_DEFAULT_PUBLIC_KEY` at native build time from
its `AFFINE_COMMUNITY_DEFAULT_PUBLIC_KEY_V2` Actions secret. Our native build
harness did not supply it or reject an invalid baseline before recording success.
The subsequent generic paid-plan denial is misleading for this broken-baseline
case. Five causally relevant files are identical to both pinned upstream bases.
See `verification/ai/BYOK-DIAGNOSIS.md` and `candidate-byok-source-cause-01.log`.
Earlier references to a required paid/licensed QA workspace are superseded by
this diagnosis. Do not recommend purchasing anything to repair the native build.

Web now rebuilds as **aiwork044** (`build-web-byok-01.log`); its 1022-file manifest is
`candidate-web-aiwork044.sha256`. Source remains exactly source-134532, with the
867-test original/upgraded suites and aiwork044 mobile qualification unchanged.
Browser run 06 is terminal diagnostic success: real UI password sign-in, client-
created workspace, Settings → Integrations → BYOK locked panel and normal browser
GraphQL profile creation with the existing DeepSeek key. The server rejects it
with `Forbidden` / `ACTION_FORBIDDEN` before provider use. The workspace has one
member but a zero-member quota. Plugin capability discovery returns generation 1;
no plugin execution or live model round trip is proved. No mocks/grants, zero page
errors; all owned processes/containers cleaned up. Runs 01–05 retain earlier UI/
fixture failures, and HTTP 01–04 retain missing-asset/frontend-role failures.

To unblock full browser AI/plugin acceptance, obtain the official community
verification build input through an upstream-supported channel and rebuild the
candidate without changing trust or signature checks. Require the normal baseline
resolver to validate and grant BYOK/nonzero quotas before testing key entry, live
streaming and a consented model/plugin round trip. The signed default license is
already in source. No official input distribution route was found in the inspected
docs/repository. Budget unchanged at 145 reserved cents / 29 requests; no new model
calls, commits, pushes or production changes. All diagnostic runners are terminal.

Production run 12 is terminal failure, not live: during the failure, a fresh public
HTTPS connection times out before TCP connect, while origin authentication over
verified SSH returns HTTP 200 for the same regular QA account. Deployment identity,
configuration hash, restart count and OOM state remain unchanged. The user identifies
the path as ArvanCloud → 185.155.8.118/Nginx Proxy Manager → 172.20.1.120:6806.
No DNS, SSL or production infrastructure changes are authorized for this AI task.
All current candidate testing is loopback-only. No Cortex operations.

**Earlier continuation (22 December 2026, restored-source send qualification):**
reviewed selection metadata now projects into source chips and the captured send
payload. Selected references remain separate from manual runtime selections;
restoration itself neither synchronizes sources nor generates a message. Explicit
Send uses normal selected-document readiness, including on retry. Successful
message acknowledgment clears only the captured context occurrences, preserving
later reselections. Stale rendered source removals cannot change newer selections.

Both original and upgraded suites pass **867 tests / 42 files** and core types.
Mobile **aiwork044** builds and combined browser run 01 passes Chromium/WebKit with
zero page errors, actual reviewed import, source metadata on the GraphQL wire and
acknowledged context removal in IndexedDB. Readiness/session/stream responses are
synthetic: this is not live-provider or signed-in plugin-dispatch qualification.
The two source-chip screenshots were inspected. All 65 dirty frontend paths pass
the repository's strict style checks, with generated-file exclusions preserved.

Current archive: `source-20261222T134532Z.tar.gz`, SHA-256
`117bea26b6ce347e478503953f54b777d8c885f58f5ef6ff216dcd1089e555a3`, with
71 dirty fork files / one SDK declaration. All four restored-source-01 three-stage
previews pass; latest-source tree is `5cd83cf70d90c4e87e862726c46a46fea31465f5`.
`restored-source-final-audit-01.log` verifies current source, exact upgraded bytes,
1379 mobile files, nine browser-harness files, terminal tests and private budget.
Android/web/Electron remain aiwork029; production and native backend are unchanged.

Read-only production timeout diagnosis continues. Baseline probes through fresh
public HTTPS and origin loopback over verified SSH both authenticate the regular
QA account successfully. Production browser run 12 is currently live with paired
probes for comparison during the failure; do not infer a resolved production bug
from the successful baseline. Five credential-filter/header-safety tests pass.
No model calls, grants, commits, pushes, deployment or Cortex operations occurred.
The shared reservation remains **$1.45 / 29 requests**, not the actual invoice.

Next: collect run 12; preserve external requests separately from an unrelated typed
or selected-context draft, with explicit review and acknowledgment. Full runtime
scope/focus/tag/collection/file recovery, response-loss idempotency, live authorized
AI/plugin integration and every release gate remain open. No signed-license
verification was disabled, including for the requested temporary in-app test.

**Earlier continuation (22 December 2026, selection-context recovery):**
recovery now retains selection snapshots, combined Markdown, HTML and document/
attachment references through owner-keyed storage, exports, explicit review and
restoration. Version 2 records/exports retain version 1 read compatibility; future
record versions fail closed. Bounded validation, defensive copies, stale-field
conflicts and atomic image/metadata writes are covered. This is the persistence
foundation for pending sends, not a completed pending-message inbox or runtime-chip
restoration feature. Attachment references are metadata, not recovered file bytes.

Twenty-five regressions were reproduced before the fixes. Final original and
upgraded suites each pass **844 tests / 42 files** and core types. Current source archive is
`source-20261222T133327Z.tar.gz`, SHA-256
`7b9752a443fedee02e30307413b1adfba9e33083e3eb66f5a7ce45008c4e1c27`, with
69 dirty fork files / one SDK declaration. All four recovery-context-02 stage
previews pass; latest-source tree is `ed8ec77489a9c05250fcd924beaa358df8bb662a`.
Mobile **aiwork043** builds and combined browser run 01 passes Chromium/WebKit with
zero page errors, actual IndexedDB metadata recovery and inert review fields.
The two later source edits are test-only; runtime/build/harness provenance is checked.
Style checks pass after fixing the three test array-construction violations.
Final original full-03 and upgraded upstream-complete-context-01 are terminal
successes. Final source/build/harness and private-budget checks pass; all runners
are terminal. Next: permission-safe runtime source-chip restoration and acknowledged
context consumption, then the separate retained external-request inbox. Full
release qualification remains open. See `verification/ai/PLAN.md`.

The user has no licensed QA workspace. Signed-license verification remains
unchanged; no workaround or grant was added. The native authorization preflight
confirms both BYOK entitlements false with zero grants/model calls. Production
mobile run 11 still fails: both API-context and ordinary page-fetch session probes
time out, even with no controlling service worker. Subsequent read-only service/
database snapshots show unchanged deployment, no restart/OOM and zero blocked DB
sessions; these snapshots do not establish the timeout's root cause. See
`production-browser-11.log`, `production-health-01.log` and
`production-db-health-01.log`. No production changes or additional AI spend;
the shared reservation remains **$1.45 / 29 requests**. No Cortex operations.

**Earlier continuation (22 December 2026, persisted BYOK upgrade):** an original
native process now creates two stored provider profiles in an isolated normal
runtime, verifies both against DeepSeek, exits, and hands the same database to the
upgraded process after applying the one additional upstream Prisma migration.
The upgraded process reads the existing profiles and passes chat/tool/structured
checks in both API dialects **without receiving the provider key again**.
Public profile metadata/validation, credential generation and stored credential
bytes are unchanged across the observed upgrade. See
`verification/ai/native-deepseek-upgrade-02.log`.

This uses normal frontend runtime mode with real, owned PostgreSQL and Redis,
not script mode. Both native processes have distinct recorded PIDs and the first
exits before migration. No existing account/workspace is used: a synthetic regular
user and private owned workspace are seeded only inside the disposable database.
The test does not grant entitlements or exercise signed-in controller authorization.
All owned containers and temporary configuration/database secrets are removed.

The native harness now shares `native-ai-fixture.mjs`; both refactored original/
upstream setup-only runs pass without model calls. The initial upgrade fixture
failed before migration with insufficient diagnostics; its failure is retained.
Redis readiness polling and sanitized stage diagnostics were added before run 02.
Do not treat that initial fixture failure as a provider or product defect.

The shared DeepSeek ledger now reserves **$1.45 / 29 requests** of the user's
**$5 maximum**. Keep the existing ledger; do not reset it. Source remains exactly
source-20261222T125448Z, with 813 tests on both bases and aiwork042 Chromium/WebKit
qualification unchanged. All runners are terminal. No product-source, production,
entitlement, deployment, commit, push or Cortex change occurred.

Next: authenticated streaming and actual plugin invocation without bypassing
permissions; external-send preservation when busy/unavailable; complete-context
recovery; response-loss idempotency; production mobile diagnosis and all remaining
client/upgrade/release gates. This proves one observed persisted-provider upgrade,
not full release readiness or compatibility with every future upstream version.

**Earlier continuation (22 December 2026, native DeepSeek qualification):** the actual
original and upgraded native addons now each pass six live BYOK draft probes:
chat, tool calling and structured output, using both Chat Completions and Responses.
`native-deepseek-01.log` and `upstream-native-deepseek-01.log` are terminal successes.
Each uses an owned, loopback-only disposable PostgreSQL instance; all **126 original
or 127 upgraded Prisma migrations** and native migrations run before the probe.
Containers and temporary database/configuration credentials are removed afterwards.

`native-deepseek-provenance-01.log` compares the original/upgraded build archives
against all **445 / 448 current native build source files**, with exact membership
and byte hashes, and verifies both actual addon hashes and remote terminal builds.
This is real native adapter/model interoperability, not just a copied HTTP request.
It is **not** signed-in application, entitlement, streaming tool-loop, plugin
dispatch or in-place database-upgrade qualification. These are development addons
without the approved commercial verification inputs. Runtime script mode is used
for this isolated probe, not to change any production policy.

The shared private DeepSeek budget ledger now reserves **$1.05 / 21 HTTP requests**
against the user's **$5 maximum**. This is a conservative reservation, not the actual
invoice. Keep using that ledger for every future provider probe; do not reset it.
No production changes, source edits, commits, pushes or Cortex operations occurred.
The source archive remains source-20261222T125448Z, with 813 tests on both bases and
the aiwork042 Chromium/WebKit qualification unchanged. All runners are terminal.

Next: persist BYOK configuration through an actual original-to-upgraded database/
native restart, then exercise the signed-in streaming/plugin path without
bypassing permissions. Persistent-profile operations reconcile embedding state:
use the normal isolated runtime composition rather than script mode for that test.
External-send preservation, complete-context recovery, response-loss idempotency,
production mobile diagnosis and every release gate remain open.

**Earlier continuation (22 December 2026, picker navigation and DeepSeek):** the user
explicitly authorized use of their supplied DeepSeek key with a **$5 maximum** and
no key in Git. It is now stored only in the private local `ai-tests` directory,
mode 0600. The bounded live harness passes model discovery, streaming chat, a
function-call/result round trip and Responses on `deepseek-flash`. See
`verification/ai/deepseek-live-03.log`. Its persistent ledger reserves $0.45 across
nine HTTP requests so far; this is a conservative budget reservation, not the
actual invoice. All future provider probes must share that budget, never reset it.
No production provider, grants, deployment or existing documents were changed.
Application/native/plugin end-to-end live AI remains unqualified.

Picker review reproduced **23 failures**: empty/shrunken results can throw,
reordering changes the selected source, stale clicks still act, document-wide
keyboard handlers intercept other controls, scroll frames outlive teardown, and
action failures expose raw errors. Both menus now retain source identity, validate
render/query/owner membership, scope keyboard events locally, cancel scroll frames
and bound diagnostics. Candidate menus explicitly receive keyboard focus.
The focused suite passes **62 tests / two files**. With fixture annotations fixed,
both original/latest suites pass **813 tests / 42 files** and core types. All 53
dirty frontend files pass strict lint/format and diff checks.

Current archive: `verification/ai/source-20261222T125448Z.tar.gz`, SHA-256
`cc354ea6d091c6597ce662bdcb2935577aad819019db5b4ca6a347a6c9616d15`.
There are **59 dirty fork files / one SDK declaration** on unchanged candidate
heads. Exactly three menu/test files changed since source-123741. All four
navigation-01 stage previews pass; latest-source tree is
`cd953d8959738ffac5b07becb2e5e1aa88b52e0c`. Mobile **aiwork042** builds and combined
run 04 passes Chromium/WebKit with zero page errors, including real keyboard
actions against synthetic search results in the actual bundled popup. Earlier
WebKit runs failed because React refreshes restored local-workspace restrictions
over the fixture's one-time property override. The fixture now transforms those
updates consistently and restores the original accessor/configuration afterwards;
no production permission logic changed. All runners are terminal. Post-browser
source/build/harness checks pass and the WebKit picker screenshot was inspected.
No commit/push/deployment/release acceptance or Cortex operation.

Next: bounded live application/native/plugin integration using the authorized
DeepSeek access, external-send preservation when busy/unavailable, complete-context
recovery, response-loss idempotency, production mobile diagnosis and all remaining
client/upgrade/release gates. The direct API success does not close those gates.

**Earlier continuation (22 December 2026, late destination transitions):** selection
requests now retain the exact set of matching chat targets. Mounting or rebinding
a new destination during extraction invalidates the old request; unrelated views
do not. Registration/removal, reactive host changes and publication-time checks
cover the transition. Cancellation immediately releases every captured target and
registry subscription, including reentrant capture and partial failure.

Seven regressions were reproduced before the fix. Current **773 combined tests /
41 files** (760 frontend plus 13 shared), core types and changed-file style pass;
the same 773 tests and core types pass on the materialized latest upstream.
Mobile **aiwork041** builds and passes combined Chromium/WebKit checks with zero
page errors, including opening a closed chat from a completed editor selection.
All runners are terminal. Post-browser source and all 1379 build-file checks pass;
the destination screenshot was inspected. API/session responses remain synthetic.

Current archive: `verification/ai/source-20261222T123741Z.tar.gz`, SHA-256
`2359f47c0e54aa63d8941757954fe16652f0318df3663768a4685bd2f5570af7`.
There are **57 dirty fork files / one SDK declaration** on unchanged candidate
heads. Exactly four frontend AI files changed since source-123148. Backend/native/
shared picker/SDK are unchanged. All four transition-01 three-stage previews pass;
latest-source tree is `83e67034af0e82c909234221fd4970c38de57574`.

The preceding destination checkpoint is fully terminal: strengthened full-03 and
upstream-02 each pass 763 tests; aiwork040 browser run 03 passes both engines with
actual session switching, newer typing and zero page errors. Its populated-session
fixture corrects the earlier invalid new-session setup without changing product
code. Those results are historical after the four-file transition change.

Production run 09 adds timing evidence: one session request completes with HTTP
200, then subsequent requests abort after about two and fifteen seconds while
mobile remains blank. This narrows the symptom, not the root cause. Run 10 times
out during discovery before its additional browser/API transport probes can run.
The user supplied `https://api.deepseek.com`, model `deepseek-flash`, and confirmed
OpenAI compatibility. Official DeepSeek documentation confirms the model, streaming
and tool calls. The pasted credential has not been used or saved; a rotated key in
a private local file and a test-spend limit were requested. No model invocation,
provider/deployment/key/existing-document/Cortex change or release acceptance.

Next: menu keyboard/result ownership, then external-send preservation when busy or
unavailable, complete-context recovery, response-loss idempotency, production
mobile diagnosis and every remaining gate in `verification/ai/PLAN.md`.

**Earlier continuation (22 December 2026, selection destination ownership):** source
preparation now captures the existing chat destination before cancelling an older
request. Session changes (including away-and-back), Stop, teardown, account changes,
new typing and explicit context replacement invalidate unfinished extraction.
Unrelated chat views and normal metadata/render updates do not cancel it. Parent
selection revisions, not stale child properties, distinguish these cases in chat,
Playground and peek. Invalid detached/wrong-workspace publishers no longer cancel
valid pending requests. The completed suites pass **763 combined tests / 40 files**
and core types on both bases, plus changed-file lint/format/diff checks. A subsequent
test-only change strengthens the actual session-away-and-back assertion and checks
listener release. Original-base full-03 is running (session 41387); its upgraded
rerun and corrected browser run 03 have not started. Do not edit tested source.

Current archive: `verification/ai/source-20261222T123148Z.tar.gz`, SHA-256
`786afa58d07388947d3864b027052be6779d724406d34240a76496b567e1ca06`.
There are **56 dirty fork files / one SDK declaration** on unchanged candidate
heads. This checkpoint changes exactly 12 frontend AI files relative to the
selection-origin archive; backend/native/shared picker/SDK are unchanged. All four
destination-03 three-stage previews pass, with private latest-source tree
`b35d9e5c14ce23a8b15aca2e3ce5d72f09441c4f`. Mobile aiwork040 has the unchanged
runtime source, but browser runs 01/02 are terminal fixture failures: new-session
creation requires a populated session, not an empty draft/session. The harness now
loads synthetic history before invoking the actual action; qualification remains
pending. No commit/push or release acceptance.

The preceding selection-origin checkpoint passes 737 combined tests / 40 files
and core types on both bases. Its aiwork039 browser checks pass Chromium/WebKit.
Toolbar/edgeless publishers reserve ownership before exporting; page extractors
snapshot all selection inputs before awaiting, and edgeless captures members and
attachment identifiers before reads. Source revisions/teardown abort extraction.
These are real client/exporter checks with synthetic API responses, not live AI.

Next: qualify the current build, then preserve external sends when busy/unavailable,
complete-context draft recovery, response-loss idempotency, menu keyboard edge
cases and every client/provider/upgrade/release gate in `verification/ai/PLAN.md`.
Also audit destinations first mounted/rebound after extraction begins. Production
run 07 passes QA authentication and desktop Chromium but reproduces blank mobile
Chromium with three aborted auth requests. Run 08 times out at session discovery
before reaching WebKit. Plugin capability discovery remains an HTML fallback;
AI route choices are empty. No model/provider/deployment/key/existing-document/
Cortex change occurred. Neither failed production run is a completed sweep.

**Earlier continuation (22 December 2026, source picker ownership):** file/image
pickers now retain their original callbacks, reject obsolete results, and cancel
on popup/account/runtime teardown. Composer ownership signals reach the popup;
hidden inputs and abort listeners are removed on cancellation. A reentrant picker
cannot be overwritten by the operation that cancelled it. Doc/tag/collection
actions also retain their original callback and source ID across popup teardown.

Browser testing exposed an additional interaction: the hidden input's activation
was reaching the popup's click-away handler and cancelling an ordinary upload.
That event is now contained without preventing the browser's file chooser.
The optional shared `openFilesWith(..., { signal })` option is backwards compatible;
it cancels the application's wait and rejects late results, not the native OS UI.

Current source passes **697 combined tests / 36 files** (684 frontend plus 13
shared-picker tests), core types and changed-file style on the original base.
The newer-upstream suite and core types pass against the same source. SDK checks pass
all 322 declarations / 13 shared entry points / seven plugins. Mobile **aiwork038**
passes Chromium/WebKit upload, cancellation, late-native-result, stream/retry,
context ownership, history/RTL and reviewed recovery checks with zero page errors.
Browser API responses remain synthetic; the standard input chooser and IndexedDB
persistence are real. The local-only add-context menu is enabled by the fixture.

Current archive: `verification/ai/source-20261222T115658Z.tar.gz`, SHA-256
`23737bb0a052f6243f6264424ce5eb7962c4576f79c03fdf62c2ed4e7349e5cd`.
There are **45 dirty fork files / one SDK declaration** on unchanged candidate
heads. This checkpoint changes six frontend AI files and two shared picker files;
backend/native/SDK source is unchanged. All four picker-02 three-stage previews
pass, with private latest-source tree `20248f2f181f7dbff85c964839b8ed1391b0e7e0`.
Android/web/Electron remain aiwork029. All runners from this checkpoint are
terminal. No commit/push or release acceptance.

Next: pre-extraction ownership in toolbar/edgeless publishers and consistent
selection snapshots across extraction awaits, then complete-context draft recovery,
response-loss idempotency, rendering lifecycle review and every remaining release
gate in `verification/ai/PLAN.md`. These are still open, not closed by picker tests.
Production remains at the previously recorded run-06 limitations; no new model,
deployment, provider, signing-key, existing document or Cortex operation occurred.

**Earlier continuation (22 December 2026, parent context ownership):** the four
reproduced quote/Markdown/image regressions are fixed at the authoritative parent,
not by comparing stale child properties. Parent captures track explicit selection
revisions and individual image occurrences. Appends use current parent state;
removal targets the exact rendered occurrence, including duplicate File objects.
All three composer owners are wired: chat panel, Playground and chat-block peek.
Send captures authoritative context before asynchronous preparation and checks
parent/account/runtime ownership again before cleanup.

**662 frontend tests / 34 files**, core types and changed-file style pass on the
original base; the same 662 tests and core types pass on the observed latest
upstream. There are 38 additional tests since the runtime-ownership checkpoint.
Mobile **aiwork036** builds. Chromium/WebKit context-ownership, persisted-draft,
stream/retry and recovery checks pass in `context-ownership-mobile-01.log`.
Stronger final-DOM and decoded-image assertions also pass in run 03 on both
browsers, with zero page errors. Run 02 exposed a harness query that did not cross
the image grid's shadow root; the corrected locator preserves the strict checks.
The earlier partial-answer screenshot settles to the complete answer when awaited;
no renderer fix or permanent renderer failure is claimed.

Current archive: `verification/ai/source-20261222T113947Z.tar.gz`, SHA-256
`2ce7de50b910ca5c57d47b347275be11d8f55a386f67d0b48f305c077e1b3080`.
There are **40 dirty fork files / one SDK declaration** on unchanged candidate
heads. Thirteen frontend AI files changed since the preceding snapshot; backend,
native and SDK sources are unchanged. All four context-01 three-stage previews
pass; latest-source materializes tree `a974a85bdda2f21a633939475f28bfdc43733f51`.
Android/web/Electron remain aiwork029. All runners from this checkpoint are
terminal. No commit/push or release acceptance.

Production run 06 revalidates the dedicated QA session. The correct capability
route still returns HTML, and the account still has no AI route choices. Mobile
Chromium then times out on the actual deployed client with an empty visible body
and three aborted auth-session requests; zero page errors is not a successful
smoke test. The four-profile sweep remains open. No model, deployment, provider,
existing document or Cortex changes occurred.

Next: async source-producer ownership, complete selected-context draft recovery,
response-loss idempotency, rendering lifecycle review and the full remaining
client/upgrade/release gates in `verification/ai/PLAN.md`. The goal stays active.

**Earlier continuation (22 December 2026, composer ownership):** nine failing
regressions exposed runtime draft loss when text changed away and back, the same
attachment was re-added, or a selected source was replaced. Runtime cleanup now
tracks text revisions and individual attachment occurrences. File-scope removal
and replacement affect only their own attachments; selectors own copied metadata.
Sixteen new regressions cover preparation, retry, active streaming, duplicate
removal, scope reset and unrelated preference changes.

Current source passes **624 frontend tests / 33 files and core types on both
original and latest-upstream bases**. Build **aiwork035** passes Chromium/WebKit
stream/retry, occurrence-ownership, history/RTL and reviewed recovery checks with
zero page errors. The occurrence probe drives the real bundled runtime through
actions; its API responses remain synthetic, not a live-provider claim.

Current archive: `verification/ai/source-20261222T112241Z.tar.gz`, SHA-256
`6c4aa0d4e5774efc3e94f515507749769b0a64939f4edbd5481ad1455185f329`.
Still 33 fork files / one SDK declaration on unchanged candidate heads; only the
two runtime files changed since the preceding archive. All four ownership-01
three-stage previews pass, with private latest-source tree
`45c331071e18e1c77854f7bf4c7c5a825f3678b8`. No commit/push or release acceptance.
Android/web/Electron remain aiwork029; all current runners are terminal.

Production briefly became reachable again. The same QA account signs in normally
and has a fresh private `session.json` (0600); the previously exposed session stays
revoked. Desktop Chromium smoke passes again. The mobile attempt rendered its
home page without page/request errors but failed a debug-hook readiness assertion;
its revised DOM/navigation-state check still needs qualification. A subsequent
discovery attempt times out with sanitized diagnostics. The new plugin capability
route still returns HTML, and the QA account has no available AI route. No model,
deployment, provider setting, existing document or Cortex change occurred.

Next: the separate Lit input/content path still needs quote/Markdown/image
ownership hardening; runtime fixes do not close that gap. Continue source-producer
ownership, complete-context recovery, response-loss idempotency and every remaining
client/upgrade/release gate in `verification/ai/PLAN.md`. The full goal stays active.

**Earlier continuation (22 December 2026, 11:17 UTC):** the user authorized production
testing and creation of a dedicated account. A regular, non-admin QA account now
exists on `https://notes.hexaops.ir`; normal password sign-in and authenticated
session lookup pass. Credentials are stored only in
`/home/null/.local/state/betteraffine/production-test-account/account.json`
(0600 inside a 0700 directory). Its reserved `.invalid` address has no mailbox;
email remains unverified. No existing documents, provider settings, deployments
or signing keys were changed. Cortex remains prohibited.

Production's actual `/api/copilot/plugins/capabilities` route returns the HTML SPA
fallback, not the generation contract. The authenticated chat-route query returns
no choices and no default target. No model was invoked. Chromium desktop smoke
passes against the actual deployed `5e28713b7` client; the four-profile sweep is
not qualified. Subsequent public HTTPS connections time out, including both CDN
addresses, while the origin container remains healthy and unchanged.

One failed Playwright request printed its QA session cookie. The diagnostic was
redacted, the session revoked through normal sign-out, and its old cookie verified
unable to authenticate. The invalid local session file was removed. Account
passwords were not printed. Both new harnesses now suppress raw request exceptions;
three synthetic redaction controls pass. Reauthenticate with the saved account
after public connectivity returns; do not reuse the revoked session.

The three runtime fixes now pass **608 frontend tests / 33 files and core types on
both original and latest-upstream sources**. Actual mobile **aiwork034** passes
Chromium and WebKit stream/retry, unique draft-tab, history/RTL and reviewed recovery
checks, including exact text/image export, cancellation and original-draft
restoration. Those candidate browser API responses are synthetic, not production
or real-provider execution. All listed runners are terminal.

Current archive: `verification/ai/source-20261222T110146Z.tar.gz`, SHA-256
`5637e208580c2edcfa09bf2c90a0d21a4b2d24b5ace6142f33e7c325d6a1b5b3`, exactly
33 fork files / one SDK declaration on the unchanged candidate heads. New changes
remain confined to runtime.ts and its tests; backend/native/SDK are unchanged, as
verified by `chat-stream-final-provenance-01.log`. Build 32 and browser runs 06/07
are terminal success; only 07 enabled the recovery workflow. All four stream-05
upgrade previews pass, and the private latest checkout is materialized at
`a38181be580da16f2ffa324c3fd33626b3a3a3be`. Android/web/Electron remain aiwork029.

The earlier target/account question is answered. Production tests and this QA
account are authorized, not provider/key changes or premature deployment. See
`verification/ai/PLAN.md` for precise evidence and the remaining full goal. Local
ownership/recovery hardening and release qualification continue; no new commit,
push, completed goal or release acceptance is claimed.

**Earlier local checkpoint (22 December 2026, 10:49 UTC):** the user authorized new
candidate branches. Active source worktrees now use **`ext-sdk-ai-candidate`** and
**`sdk-ai-candidate`**. Original published branches, their heads and all dirty files
were preserved. No new commits, history rewrite or push occurred.

Ordinary chat now requires an explicit versioned stream completion instead of
treating a disconnect as success. Queued final text/attachments are retained;
cancellation wakes pending reads; timers/listeners are released; and response
buffers are bounded. The matching backend emits completion only after a successful,
uncancelled stream, never after projected action errors. **601 frontend tests / 33
files**, **24 backend boundary tests**, core/backend types and changed-file style
pass. This protocol requires the updated backend; old servers fail closed rather
than falsely confirming a truncated answer. Backend-first rollout remains a gate.

There are **33 uncommitted fork files and one SDK declaration** beyond the pushed
heads below. Current archive: `verification/ai/source-20261222T104551Z.tar.gz`,
SHA-256 `73001a540ba5ad2dbb4bc141e2a2f91a595d309216188d6e61ff44ba8bf9b23e`.
Mobile **aiwork030** builds; real bundled-client browser stream checks are running.
Android/web/Electron remain **aiwork029**, predating this protocol fix.

The complete aiwork029 native workflow passed: all 18 instrumentation tests,
Gboard chat/editor, seven cached plugins offline, native boards, recovery imports,
isolated draft-database loss, cold restart and exact original-draft restoration.
The additional real touch-scroll probe also passes and restores the original draft.
Installed development APK SHA-256:
`90bec70b1196c8100ee934c55690b01c96d841fc84c95c37aef4c215d0ccb21d`.
Web/Electron still need current runtime/package qualification; none are final releases.

The newly observed upstream `75496a57da74114dd7f56b5d783bfd2df2f10b8c` now has
its own rebuilt development addon, SHA-256
`717ad8d5665862675e4b438ce90b677a6d376378df1499392082299c264327fb`, with matching
124/29 runtime methods, 64 prompt configurations, seven Rust prompt tests and 19
backend boundary tests passing before the latest stream change. Original-base
source still binds the separate `server-native-ai-history.node` addon. Approved
licensing-key inputs remain absent; no production addon was replaced.

Prior latest/alternate/forward three-stage previews, 569 upgraded frontend tests,
core/backend types, 263 host tests, 162 SDK tests and 322 declarations / 13 shared
entry points / seven plugins remain recorded. Refreshing upgraded-source proofs
for the new stream change is in progress. See `verification/ai/PLAN.md` for exact
evidence and the full remaining goal. No release acceptance; Cortex, baseline
checkouts, production and the original emulator remain untouched.

**Earlier local checkpoint (22 December 2026, 10:31 UTC):** selected context now
survives native prompt history; failed sends retain their original retry payload;
draft cleanup waits for actual message persistence; and attachment preparation
cannot silently switch to later source/model choices. Invalid message-save
acknowledgements fail before generation, and chat-channel shutdown is reentrancy-safe.
**569 frontend tests**, **263 host tests**, **162 SDK tests**, SDK/runtime parity
and all **322 upstream declarations / 13 shared entry points / seven plugins** pass.
Mobile **aiwork029** passes Chromium and WebKit retry and close/reopen recovery,
both with unavailable message persistence and synthetic malformed acknowledgements.
These are real bundled-client checks with synthetic API responses, not live AI.

The rebuilt development native addon preserves current and historical selections,
roles and byte limits. Its seven Rust prompt tests and 19 backend boundary tests
pass. The scratch checkout now binds to `server-native-ai-history.node`, SHA-256
`f67132cac7ddd3258c685e3c87ab4ac5a158ec5d0caeb106dbbe42fedf951fd6`.
Approved licensing-key inputs are still absent; no production addon was replaced.

There are **30 uncommitted fork files and one SDK declaration** beyond the pushed
heads below. Current archive: `verification/ai/source-20261222T101120Z.tar.gz`,
SHA-256 `f79cbde3ffdd96e679a35c256f8dbfc71c914a7d1402d243fd89f4781d117b4d`.
Android aiwork029 is now packaged and installed on the owned emulator with exact
asset/native/signature checks and preserved app data/first-install time; native
device qualification is in progress. APK SHA-256:
`90bec70b1196c8100ee934c55690b01c96d841fc84c95c37aef4c215d0ccb21d`.
All four renderer distributions now build as **aiwork029**; the web and Electron
renderer rebuilds still need their current-runtime/package qualification.
Isolated three-stage tree previews pass the newly
observed upstream canary `75496a57da74114dd7f56b5d783bfd2df2f10b8c` and an
alternate upstream base; alternate-to-latest replay reproduces all three stage
trees. Latest-upstream host/SDK compatibility, **569 frontend tests** and core/backend
types pass; matching native build/tests and backend runtime qualification remain
in progress. Native aiwork029 already passes layout/recovery, all 18 instrumentation
tests, real Gboard chat/editor checks and seven-plugin offline restoration; the
remaining serialized board/recovery/restart steps are still running.
No active branch was rebased and no new commits or branches were created.
See the newest checkpoint in `verification/ai/PLAN.md` for exact job/evidence
state and the full remaining objective. No new commit, push or release acceptance.
Cortex, baseline checkouts, production and the original emulator remain untouched.

**Earlier local checkpoint (22 December 2026, 09:32 UTC):** explicitly selected
quote/Markdown, native canvas snapshots and HTML now reach the actual chat message
request. Send-time state is captured before asynchronous session/editor work, and
completion preserves newer composer edits. **537 frontend tests**, core/backend
source typechecks and strict changed-file style pass. Mobile **aiwork024** passes
Chromium/WebKit routing, real serialized multipart message payload checks and the
existing recovery/history/RTL suite. Session responses are synthetic and message
creation deliberately fails; no real provider/model execution is claimed.

The native chat prompt source now includes those explicit selections as untrusted
data. Negative controls prove the old native addon drops them. **The replacement
native build is still running** on `root@192.168.186.149`, owned stage
`/dev/shm/ba-ai-native.tLiC7ajK`, launcher PID **3706030**, cargo **3706105**, rustc
**3706156**. `verification/ai/selected-context-native-progress-01.log` confirms
active compilation at 09:32:30 UTC. Poll that stage/handle; do not restart it.
The active checkout still references the older addon, so new backend prompt
qualification is pending. No running server or native application was replaced.

There are now **23 uncommitted fork files and one SDK declaration**. Archive
`verification/ai/source-20261222T093230Z.tar.gz`, SHA-256
`04a0202add47473ebc1fe7ea5a620329ed31e189aae2c06dc3431bc37607f73f`, supersedes the
earlier local snapshot. Installed Android remains aiwork022, web/Electron aiwork002.
Resume with native completion, rendered-prompt/backend tests, then the remaining
retry/history/source-capture and full release gates in `verification/ai/PLAN.md`.

**Earlier local checkpoint (22 December 2026, 09:21 UTC):** request routing now
binds open/send events to their account, provider, editor and document, preserves
queued context through nested mounting, and transfers preview requests only to
the matching main editor. React runtime ownership initializes before chat mounting
and reattaches correctly during Strict Mode replay. **533 frontend tests across
32 files**, core types and strict changed-file style pass. Mobile **aiwork023**
passes real bundled-client Chromium/WebKit routing, draft recovery and existing
chat/history checks; this is not a real-provider test. Installed Android remains
aiwork022, and web/Electron remain aiwork002.

Fork CI **51015924211** is terminal: upstream, both web shards and desktop contract
passed; mobile-and-SDK failed its exact-build composite step. Local reproduction
found one stale SDK declaration, the native canvas `createElementData` seam.
That declaration is corrected locally; all 322 declarations, 13 shared entry
points, host/test-kit/packed integrations, SDK types, 162 SDK tests, catalog build,
packed AI consumer and 15 marketplace tests now pass locally. Clean-install CI
must still be rerun after publication; remote failure logs were inaccessible.

These **15 fork files and one SDK declaration are uncommitted and unpushed** on
top of the published heads below. Source archive:
`verification/ai/source-20261222T092126Z.tar.gz`, SHA-256
`28f092775997c41f9b6cf7c618ccfa19a2e5b55051cbc8237ecc505c1f03acb7`.
See the routing/CI checkpoint in `verification/ai/PLAN.md` for evidence and the
remaining full goal. No Cortex, production, original emulator or baseline changes.

**Current pushed checkpoint (22 December 2026):** at the user's explicit request,
`ext-sdk-ai` is pushed to the personal `hashieh` remote at
`c876798d237996cc684e1793fcab291252f21fdc`; `sdk-ai` is pushed to the external
SDK's `origin` at `fa1b52f34519468bdba0e503cbda85ff417181f0`. Both working trees
were clean at that checkpoint. The fork contains exactly three linear host/seams/distribution commits
above upstream `168c75c38729bb73abfbfbdeee5a1148ff34b978`, and its workflow pins
the pushed SDK. No force push, upstream push, production deployment or release
publication occurred. Original-base replay preserves the exact final tree;
latest/alternate-upstream replay and full CI qualification remain open.

That pushed source passes **484 frontend, 263 host and 162 SDK tests**, core/SDK types
and strict changed-file style. Composer context now has owner-bound callbacks,
synchronous invalidation, guarded asynchronous additions/removals, sanitized
errors and collision-free chip identities. Forty new regression cases cover these
boundaries and stale sends. Global event routing and real model/tool execution
remain unfinished. These new composer changes are not yet in rebuilt clients.
Mobile and installed Android remain **aiwork022**; the complete serialized native
qualification has now finished successfully, including all 18 instrumentation
tests, actual recovery, cold restart and exact recovered-draft reopening followed
by restoration of the original draft. Web/Electron remain aiwork002.
See the newest checkpoint in `verification/ai/PLAN.md` before using historical
statements below. **The full goal remains active; this is not release acceptance.**

## Earlier checkpoints

**Resumed on 22 December 2026.** Active AI work is in `/dev/shm/ba-ai/affine`
(`ext-sdk-ai`) and `/dev/shm/ba-ai/extensions` (`sdk-ai`), based on the native-save
commits below. See `verification/ai/PLAN.md` for current evidence and open gates.
**Native/layout continuation in progress:** aiwork021 now passes actual Android
recovery picker/export cancellation, reviewed import, isolated draft-database
deletion and external-backup restoration, cold-process reopening and original-draft
restoration. All seven cached plugins and existing 24-PNG boards reopen offline.
Native Gboard/chat/editor checks pass; all 18 instrumentation tests pass after a
bounded native-input-readiness fix in the test. A crowded history-placeholder
clipping defect was reproduced in Android and Chromium, then fixed in source.
Mobile **aiwork022** passes both browsers and 444 frontend / 263 host / 162 SDK
tests; core types and style pass. Native build 12 is installed as aiwork022 on the
owned AI emulator, preserving its original install time and app data. Its native
crowded-layout regression now passes; the serialized remaining native checks are
active. See `verification/ai/PLAN.md`
checkpoint for exact source, processes and remaining gates. Cortex and production
remain untouched; this is not final release acceptance.

**Previous recovery checkpoint:** owner-keyed transactional drafts now support
explicit, reviewed recovery-file import and export of visible unsaved content.
Import never automatically adopts a file's owner, sends a prompt or edits a document.
Review shows the saved target, any different visible draft, recovered content and
missing-file metadata. Approval is single-use, expiring and revision/account-bound;
cancelled, stale and failed writes preserve the existing saved draft. Export keeps
unmodified CRLF/Unicode/whitespace and records unreadable images as missing instead
of losing the remaining backup. Ordinary image edits retain unavailable attachments
unless explicitly removed. Deleted databases reopen safely with stale-write refusal
and reviewed backup restoration; newer database versions fail closed. These are
local backups, not sync or reconstruction of already lost bytes.
Image previews now distinguish identical filename/size/timestamp metadata, release
object URLs on replacement/detachment, and use labeled 44px native removal buttons.
Earlier owner/model/menu, FileReader, draft lifetime, peek/playground, history and
deferred-send guards remain covered. Core types and strict changed-file style pass,
with **444 frontend tests, 263 host tests and 162 SDK tests**. Rebuilt mobile
**aiwork021** passes Chromium/WebKit recovery import/export, decoded-image and
keyboard-removal checks alongside transport cancellation, menus, RTL and unchanged
documents. Separate two-view tests exercise real browser IndexedDB reset/version
handling and byte-checked restoration. `verification/ai/check-draft-recovery.py`
checks the exact source archive, renderer tree and terminal evidence; it does not
accept the full release. No live model or signed-in server was used. The last
qualified native build 09 packages and installs **aiwork013**
on the separate owned emulator without resetting its data. All 18 instrumentation
tests, real Gboard chat/editor checks, seven-plugin offline restoration and
whiteboard reopening pass. Actual Android file-picker cancellation and exact
24-PNG import now pass, followed by cold-process reopening of the imported board.
The APK has 1,081 exact runtime assets, no bundled plugins, verified development
signatures and 16 KiB ELF/ZIP alignment. This is not the final signed-upgrade or
clean Rust-build qualification. Android remains aiwork013 and does not yet include
the latest account/reentrancy/peek/model/draft/recovery fixes; web/Electron remain aiwork002. The exact
current source snapshot and reproduction commands are in `verification/ai/PLAN.md`.
**Still open:** full signed-in/offline owner-transfer, native recovery picker/export,
cold-process and whole-app eviction/upgrade qualification, broader global event
routing and branch editing, live account/provider checks, current native clients
and every final release gate. Browser database deletion tests are not proof of
recovery after whole-profile deletion without an external backup.
The generation contract, lazy adapter, explicit-completion server path, bounded
tool registry and desktop chat plumbing are implemented but not yet qualified
with a live model. Trusted text/canvas proposals now have single-use confirmation,
atomic prevalidation and unit/browser-fixture coverage with native canvas models.
Flashcards now generates an editable question/answer draft, preserves source text
and schedules, and passes actual-host/plugin browser fixtures. Bounded backlink
and reviewed native-diagram tools are implemented with permission filtering and
host/native-model tests. Reusable test-kit tool/proposal fixtures and clean packed
author tests now pass. Mobile shares the web chat runtime; the rebuilt mobile app
passes Chromium/WebKit checks for menus, teardown, unavailable-history retry and
disabled AI without document changes. This is not live-provider or Android proof.
Live model/server verification and combined release qualification remain unfinished.
The development native addon rebuild finished; all 64 exported prompt configs
match source, including both plugin tools, and 18 backend boundary tests pass.
It lacks the approved licensing public-key build inputs and is not suitable for
production replacement. Primary chat controls now have keyboard semantics,
accessible names and mobile touch targets, with actual Orca announcement checks.
History now opens immediately with explicit loading/error/retry states, cancels
its transport on dismissal, and provides keyboard-accessible rows and tabs.
Initial history now also cancels through every lookup stage. Account/scope
reinitialization aborts generation/editor work, stale creation cleanup cannot
clear a newer request, and late activation/finalization cannot change a reset
chat. Peek metadata uses one scoped read with immediate cancellation on detach,
provider or account changes. Development mobile/Android **aiwork012** pass
actual initial-transport cancellation checks; 188 frontend, 263 host and 162
SDK tests pass. Live model and complete release gates remain open.
Scope-bound confirmations and delegated-editor subscription-failure cleanup have
regression coverage. Development mobile `aiwork008` passes expanded Chromium,
WebKit and Orca checks, using synthetic history responses rather than a live model.
Native Android qualification has now reproduced a keyboard-overlap defect in the
reused shell: MainActivity replaces Capacitor's window-inset listener. A native
fix passes emulator instrumentation, and the rebuilt app keeps the composer
above Gboard. The rich-text IME workaround is now scoped away from ordinary
inputs. Actual Android chat `aiwork012` passes Gboard typing, native selection,
keyboard → history → chat Back order and exact draft preservation after fixing
whitespace loss. All 18 native instrumentation checks pass, including real
WebView Unicode composition through its native InputConnection. Ordinary English
Gboard taps emit committed text; they are not counted as composition evidence.
Actual native rich-text typing, selection and deletion also pass without
changing the original test document. All seven current SDK 1.0 plugins now pass
explicit native installation approval, dependency checks, rejected approval with
no code fetch, offline reload and actual cold-process restoration on aiwork012.
Two current catalog builds reproduce byte-for-byte. These checks use the actual
marketplace handler through CDP routing, not public marketplace delivery.
Native whiteboards on aiwork012 now pass actual touch drawing, blank Save,
automatic placement, preview reopening, unchanged block identity, unpublished
draft recovery after reload and 24-PNG native export/cancellation with exact
file/image hashes. Import supplies a synthetic File; export uses actual Android
DocumentsUI and the unchanged native saver. Actual cold-process restart and
repeated offline reopening also preserve the 24 images, both drawn shapes,
independent blank board, native block/source identities and saved export.
Deleting only the empty private Excalidraw journal database also leaves those
saved boards intact after reload and repeated reopening. This does not claim
recovery of unpublished drafts after their only journal is deleted. Other plugin
consumers, signed upgrade and complete release
qualification remain outstanding.
The separate AI emulator and native-build staging
locations are recorded in `verification/ai/PLAN.md`; do not restart a live job.
See `verification/ai/PLAN.md` for evidence, remaining UI work and requested inputs.
Production is
unchanged. The user expressly prohibited all Cortex access; do not perform the
older Cortex instructions or cleanup item in this handoff.

**State at the previous pause:** Production is V11 with Excalidraw 1.5.5. V12 / SDK 1.0 is a tested, unpublished candidate. The requested two-way AFFiNE AI integration was unimplemented. The investigation below identifies the code paths and acceptance tests. No model configuration or production data has been changed for the resumed work.

The next engineer should start with the AI work on new branches from the two **native-save** commits. Retain the current candidate as a comparison point. Rebuild and requalify the combined release before rollout. The last two local test runners were deliberately stopped; no scheduled promotion or publication was set up.

## 1. Find the correct source and evidence

Workspace: `/home/null/projects/betteraffine`. Its root has no Git repository. The persistent `affine/` and `extensions/` checkouts are the **V11 baseline** used by the comparison scripts. Do not start new SDK work from their current HEADs. `affine-pr/` belongs to closed upstream PR #16111; leave it alone.

| Purpose | Branch | Exact commit |
|---|---|---|
| Current candidate, personal fork | [ext-sdk-native-save](https://github.com/b00tkitism/hashieh/tree/ext-sdk-native-save) | `3d08d8979e757d16efcda5d306ecfa9f23e86032` |
| Current candidate, external SDK and plugins | [sdk-native-save](https://github.com/b00tkitism/hashieh-extensions/tree/sdk-native-save) | `b2fe3a42bcc8fb194be3d9c26f410364ec57ca88` |
| Alternate forward-upgrade test | [ext-upgrade-native-save-middle](https://github.com/b00tkitism/hashieh/tree/ext-upgrade-native-save-middle) | `cecf9b42babdd71e982ae4f89c2b2c634d2e5af8` |
| Production fork | `ext-hardened-v11-stable` | `5e28713b78674ba9e276fd86e651952427b2dc8b` |
| Production plugins | `sdk-v11-layers` | `76096c5f38d38fe53d8dd598f97f8950f4148f67` |
| Last verified upstream canary / v0.27.5-beta.7 | `toeverything/AFFiNE` | `168c75c38729bb73abfbfbdeee5a1148ff34b978` |

```bash
cd /home/null/projects/betteraffine
BASE="$PWD/verification/sdk-1"
ROOT=/dev/shm/ba-final.PVWR5v5M
SUITE="$ROOT/verification/sdk-v11"
git -C "$ROOT/affine" status -sb
git -C "$ROOT/extensions" status -sb
cat "$BASE/remote-32.log"
df -h . /dev/shm /tmp/opencode
```

Both candidate worktrees were clean and pushed. **`/dev/shm` and `/tmp` are volatile.** If the trees disappear, use the exact commits above to create sibling `affine` and `extensions` worktrees on fresh branches. Check `git worktree list` first. Restore dependencies, generated declarations, templates and native bindings before builds. Do not overwrite another checkout's linked outputs. The four unpublished packages exist only in `$SUITE`; the Git commits and the copied evidence are durable. At pause, free space was about 720 MiB on `/`, 2.7 GiB on `/dev/shm`, 889 MiB on `/tmp`. The four packages total **769,382,363 bytes**. Allow extra space for packaging, tests and backups before copying them.

Use [verification/sdk-1/](verification/sdk-1/) for this candidate. `verification/sdk-v12/` and `/dev/shm/ba-v12.PcB5WEbb` refer to the **superseded** `82cf52522` / `48eed05cf` candidate that lacked working Android export. `verification/sdk-v11/` contains the production baseline and the reusable test harness. The name `sdk-v11` inside `$ROOT/verification` is historical; `prepare.py` writes the actual candidate pins into that staged harness.

## 2. Requirements to preserve

- Keep the SDK, marketplace and plugins outside the AFFiNE fork. Trusted renderer execution, one user-selected installation server, zero bundled/default plugins on web, desktop, mobile web and Android. A plugin update alone must not need a client rebuild. No separate Android catalog, Node runtime or isolation tiers.
- SDK/API/CLI/test-kit **1.0.0** is the first supported contract. Use exact `sdkVersion: "1.0.0"`. Do not reintroduce prototype `apiVersion`, adapters or optional old methods. Preserve documents, drawings, recovery data and selections. V11 approvals must never silently enable SDK 1.0 code. Seven fresh approval decisions; no rollback to prototype code.
- Preserve checksum approval, dependency checks, changelogs, update notifications, rollback, account boundaries, offline restart, recovery journals, saved revisions, conflict detection and persistent sync backoff.
- Seven plugins: Block index, Linked blocks, Block tools, Flashcards, Knowledge graph, PDF annotations and Excalidraw. Keep contextual workflows, tags, arbitrary properties, synced transclusion, dynamic references, backlinks, independent FSRS schedules and PDF highlight references. No plugin SQL, OCR, custom CSS or custom JavaScript features.
- Whiteboards: automatic live open, placement after first drawing or Leave, explicit blank Save, untouched Leave cancels, editable native PNG previews, independent boards, named cursors, low-latency drawing, offline editing and bulk legacy repair. Keep the 24 MiB / 20,000-element scene and 28 MiB revision limits. An old placeholder cannot recreate missing PNG bytes; repair needs a device with the original.
- Follow `AGENTS.md` for fork boundaries and the five spike checks. The V12 throwaway spike passed on the current upstream base. Recheck assumptions for a changed base or new AI seams. Keep three linear commits: host and workspace registration, core seams, distribution. Keep plugin-specific logic in the external plugins. Boot before importing `./app`; only synchronous `configure()` registers services/schemas; `activate()` after render. Use shared module identities, including Yjs, Lit, Signals and DI.
- Use `b00tkitism <alom4hdi@gmail.com>` for both author and committer. Push fork branches to `hashieh` only; fork `origin` is upstream. SDK `origin` is the personal extensions repository. Leave PR #16111 closed. Use readable control bodies and tests. No iOS release requested.

## 3. Verified on the native-save candidate

All paths in this section are relative to `verification/sdk-1/`.

| Evidence | Result |
|---|---|
| `host-31.log`, `upgrade-tests-31.log`, `typecheck-31.log`, `lint-31.log`, `format-31.log` | 187 host tests, 10 upgrade tests, host typecheck, strict lint and changed-file formatting passed. |
| `clean-*.log`, `doctor-*.log`, `catalog.log` | Clean SDK install, two typechecks, 113 SDK tests, 17 marketplace/browser tests, 3 real-host consumers, 8 test-kit tests. Four-platform doctor, 322 declarations, 13 shared entry points. Catalog reproduced byte-for-byte. |
| `vitest-{true,false}-32.log` | 122 test executions in each configuration, including sync, blobs, mobile authentication, file saver and image picker. These are two runs of the same suite. |
| `task-load-32.log`, `replication-32.log`, `independence-32.log` | 40 queue rounds, 200,000 measurements, 2,640 cancellations, zero retained test objects; replication/deletion/recovery in 2,048 closed notes; independence checks. |
| `replay-32.log`, `forward-32.log`, `upgrade-consumers-33.log` | Canary replay and beta.6 → `c1e42b63ff` → beta.7 reproduced all three stage trees. Final tree `97c100eb6811eee9b18ee0ccbd4e5de04d022dfb`. Alternate host passed consumers, replication and load tests. |
| `build-*-33.log`, `electron-package-34.log`, `check-{AppImage,deb,tar.gz}.log`, `desktop-e2e-34.log` | Four renderers identify `3d08d8979`; no bundled plugins. All three extracted Linux packages verified and launched. Electron integration passed. |
| `android-sign-32.log`, `android-catalog-33.log`, `android-ui-33.log`, `android-offline-33.log` | Signed ARM64 versionCode 6; 892 matching assets, five unchanged native/DEX files, 16 KiB alignment. Android 16 debug shell on reduced-memory emulator: seven approvals, offline restore, disconnect, cold restart, touch editing, blank board and live reopen passed. |
| [android-export-34.log](verification/sdk-1/android-export-34.log), `android-sharing.png`, `android-save-as.png` | Offline Save as cancelled cleanly, then wrote 4,077,673 bytes. SHA-256 matched the input to the native saver. All 24 embedded image hashes, IDs and geometry intact, no staged leftovers or page errors. Web Share unavailable; visible Export guidance passed. The system appended `.json` to `.excalidraw`; the importer accepts this. |
| [browser/](verification/sdk-1/browser/), `release-*-34.log` | **35 completed workflows:** 25 Chromium, 3 core, 6 real backend and 1 Linux. Both local runners stopped intentionally with SIGTERM. `autosave-race-34.log` and `linux-blank-34.log` are incomplete. Do not count them as passes or product failures. |
| `web-stage-34.log`, `market-stage-33.log` | Isolated staging only. Verified 873 web and 1,042 mobile files, admin preserved, seven ZIPs, both feeds, 148 asset responses and 14 stale-digest rejections. |

[SDK CI 50926535441](https://github.com/b00tkitism/hashieh-extensions/actions/runs/50926535441) passed all 15 steps. [Fork CI 50926700394](https://github.com/b00tkitism/hashieh/actions/runs/50926700394) and [upgrade CI 50927008932](https://github.com/b00tkitism/hashieh/actions/runs/50927008932) were still in progress at last inspection. Retrieve the jobs for both, check head SHAs, all five jobs and required steps, and save the JSON. Repeat on the AI revisions. The fork default branch still points to an older canary; verify scheduled/manual workflow availability separately.

## 4. New priority: full two-way AFFiNE AI integration

**Required for the combined release; unimplemented at the previous pause.** Current implementation and evidence are tracked in `verification/ai/PLAN.md`. Keep the changes part of the first supported SDK while it is unpublished. Do not require plugins to import AFFiNE internals, know provider URLs, handle credentials or ship models. Preserve all non-AI functionality when AI is disabled, unconfigured, offline, unavailable on a platform, or denied.

### A. Plugins → AFFiNE Copilot

1. Add capability declarations for generation and action exposure with separate consent. Update the external `packages/api/index.d.ts`, `packages/cli/manifest.mjs`, doctor, manifest/schema validation, host `src/manifest.ts`, install/update permission descriptions, runtime parity, test kit, docs and fixtures together. Show newly requested permissions during reapproval. Check the actual installed revision and account on use.
2. Provide typed `ctx.ai.availability()`, `ctx.ai.generate(...)` and `ctx.ai.stream(...)` with an `AbortSignal`, bounded text input/output, explicit context and clear error codes. Use one streaming implementation; collected and streamed text must agree. Distinguish cancellation, offline, unavailable configuration, permission denial, quota, timeout and transport/provider failure. Never treat a partial interrupted stream as a successful edit.
3. Implement a lazy host adapter behind `packages/frontend/plugin-host/src/{plugin,context,runtime}.ts[x]`. Reuse AFFiNE's `AIRequestService` and standard account, workspace, routing and provider configuration. Inspect `packages/frontend/core/src/blocksuite/ai/{provider/setup-provider.tsx,runtime/request/{provider,service,action-definitions,message-transport,copilot-client}.ts}`. `getAIRequestService()` throws when uninitialized. Check registration and current workspace/user before starting. Confirm provider setup on each platform.
4. `executeAction('chat', ...)` uses `Endpoint.StreamObject`, retains last-action state and may include tools. Inspect the event types and protocol before exposing text. Filter reasoning, tool payloads and unrelated metadata. Isolate plugin calls from the user's open conversation, retry state and selected sources. Disable recursive tool calls for generation. Enforce data minimization: only send explicitly approved context, never the entire workspace by default. Honor existing AI controls, model policies and billing limits.
5. Propagate cancellation on user Stop, iterator close, plugin disposal, installation/approval change, account or workspace switch, document change and timeout. Close the transport, settle pending promises, release subscriptions and bound simultaneous work. Diagnostics may record duration, outcome and counts; exclude prompts, answers, document content and credentials.

### B. AFFiNE chat → approved plugin tools

1. Add a generic namespaced action registry, e.g. `ctx.ai.registerTool(...)`, with owner, stable ID, description, strictly validated JSON input/output schemas, read or proposed-edit classification and disposal. Reject collisions, invalid schemas, oversized payloads and undeclared permissions. Limit tool counts, nesting, response bytes, execution time and parallel calls. No arbitrary command dispatcher or executable model output.
2. Extend the existing delegated editor protocol with two bounded operations for discovery and invocation. Candidate names: `frontend_list_plugin_tools` and `frontend_invoke_plugin_tool`. Only active, enabled, approved actions applicable to the focused document may be advertised. Bind discovery and execution to the exact owner revision. Disable stale tools immediately on removal, update, reload, permission loss and account switch.
3. **Client and server must agree.** The four current tools read editor state, selection, nodes and snapshots. Adding a TypeScript name alone will not make the model see a tool. Inspect these paths in the fork:

   | Layer | Relevant source |
   |---|---|
   | Shared protocol | `packages/common/realtime/src/index.ts` (`DelegatedToolName`, lease, request, response, cancellation) |
   | Editor lease and execution | `packages/frontend/core/src/blocksuite/ai/runtime/frontend/{delegated-editor-host,live-projection}.ts` |
   | Chat lifecycle | `packages/frontend/core/src/desktop/pages/workspace/detail-page/tabs/chat.tsx`, `blocksuite/ai/runtime/chat/runtime.ts` under the same core source root |
   | Tool display | `packages/frontend/core/src/blocksuite/ai/components/ai-message-content/stream-objects.ts` |
   | Server | `packages/backend/server/src/plugins/copilot/{delegated/{realtime,service},runtime/tool-runtime,tools/frontend-read,providers/types,utils}.ts` |
   | Built-in prompt | `packages/backend/native/src/llm/assets/prompts/built-in.json` — verify the release loads any updated tool list, including existing installations |
   | Regression examples | `packages/backend/server/src/__tests__/copilot/runtime-boundaries.spec.ts`, frontend request and chat runtime tests |

   `delegated/realtime.ts` validates an enum and caps capabilities at four. `delegated/service.ts` checks session scope, `Doc.Read`, Copilot permission, a 30-second lease and a 15-second tool deadline; successful results require `editor_state_id`. The frontend checks editor identity again **after** execution. The only observed `new DelegatedEditorHost` was desktop document chat. Verify mobile/Android availability explicitly and add appropriate registration where supported. Negotiate server support or gracefully retain existing reads against older servers. Add a disabled-host regression.

4. Use **proposal then apply** for writes. The delegated call returns an inert, bounded preview; user approval happens in a trusted host surface outside the tool timeout. Show plugin identity, operation, affected documents and exact before/after content. The model cannot approve. Bind a single-use, expiring proposal to account, workspace, session, editor, document revision, selection, plugin revision and validated arguments. Cancel invalidates it. Revalidate immediately before mutation, check document write permission, canvas locks and the declared capability. Reject stale or duplicate requests. A write inside the current read handler would change `editorStateId` and risk a misleading retry.
5. Validate every operation before entering a synchronous transaction. Yjs does not roll back a thrown callback. Preserve Undo/Redo, collaboration, independent edits and recovery. Avoid partially applying multi-document operations; narrow scope to a supported atomic operation when necessary. Never let a model read unapproved private plugin storage or run arbitrary plugin code. Treat document/tool text as untrusted data. The existing trusted-plugin model remains in force; these are controls on the AI path, not a sandbox.
6. Require native user-facing states for pending, streaming, Stop, retry, rejection, preview, confirmation, stale state, completion and failure. Make keyboard focus, screen-reader announcements, narrow screens, RTL and IME behavior part of the tests. Keep raw provider errors and sensitive content out of notifications and logs.

### C. Real consumers and the AI quality bar

- **Flashcards:** selected block → editable question/answer draft → explicit approval. Preserve original text and existing independent FSRS schedules. Reuse stale-source guards from `extensions/plugins/flashcards/renderer.ts`. No card or schedule on rejection.
- **Linked blocks / Block index:** expose a bounded read-only backlink search with source links, permission filtering and cancellation. Verify real AFFiNE chat discovers and invokes it. Do not expose private unrelated content.
- **Edgeless / Excalidraw:** support a reviewed diagram proposal through validated native shapes/connectors or the supported drawing format. Test locked endpoints, concurrent changes, cancellation, Undo/Redo, persistence and peer convergence. Keep plugin behavior outside core.
- Provide reusable test-kit fixtures for deterministic streaming, tool discovery, approval, cancellation, malformed responses, retries and stale state. Document the API, build a standalone packed consumer, and demonstrate plugin-only action updates without a client rebuild.
- Test real client → server → model/provider → client streaming and at least one real chat tool round trip on an isolated configured account with synthetic content. Test old server, disabled host, missing provider, sign-out, revoked permission, read-only and shared documents, two tabs, cross-account isolation, duplicate delivery, interrupted stream, timeout, disposal, stale selection and prompt injection. Verify no rejected request mutates data. Mock tests alone cannot certify the live integration. Report missing model configuration or unavailable hardware explicitly.
- Score AI separately, **0–2 each** for generation/streaming, discovery/invocation, permissions and safe writes, real consumer UX, and verified end-to-end operation/upgrades. Award 10/10 only with evidence for all five. No AI score has been earned yet.

## 5. Finish release engineering after the AI changes

1. **Review and repeat.** Audit all twelve areas for regressions and data loss. Pay particular attention to permission invalidation, stale tabs, projections, undo scope, delivery ordering, presence teardown, pending work, test-kit factory retention, catalog consistency and durable recovery. Fix, add regressions, rerun the full suite after every SDK/core change. Verify engine restrictions separately from SDK compatibility.
2. **Rebuild reproducibly.** Use a clean SDK archive, `npm ci`, `npm run typecheck`, `npm test`, `npm run market:build`, `node --test marketplace/test/*.test.mjs test/browser/*.mjs`, `npm run test:host -- "$ROOT/affine"`, `npm run test:kit -- "$ROOT/affine"`, `npm run upgrade -- "$ROOT/affine"`, four-platform doctor, runtime parity and byte-for-byte catalog comparison. Recheck type declarations and the 13 shared modules. CLI `upgrade` is read-only unless explicitly using `--write`/`--bump`.
3. **Commit and pin.** Push the SDK first, pin its SHA in `.github/workflows/extensions.yml`, and assemble a fresh three-stage fork series on the current upstream. `verification/sdk-1/assemble.py` is a one-shot helper pinned to the prior Android fix; do not rerun it unchanged. Update seam tests, backend build/CI and distribution inputs. Run `python3 -B packages/frontend/plugin-host/upgrade.py canary` from the fork; compare tree IDs. Adapt `forward.py` for unused branches and current targets. Confirm main and alternate CI plus clean packed consumer tests. Never push to upstream.
4. **Build all clients.** Run template generation in `packages/frontend/templates` (`node build-edgeless.mjs`, `node build-stickers.mjs`) before bundling. Build via `node tools/cli/bin/runner.js affine.ts @affine/<app> build` for `android`, `web`, `mobile`, `electron-renderer` with exact `GITHUB_SHA`; `PUBLIC_PATH=/` except stable Electron. Use `node_modules/.bin/tsc` for host typecheck. `cap copy android` may omit the registry; `android.py` verifies it against the AAB. Rebuild native code if native dependencies changed. Reuse of V11 shells depends on source identity. Give Electron Forge a dedicated `TMPDIR` with >1 GiB free and verify the actual executable; it previously returned zero with incomplete output on a full `/tmp`. `linux.py` verifies AppImage, deb and tar.gz.
5. **Refresh every pin.** Create a separate durable evidence directory and isolated suite for the combined candidate. Update `prepare.py`, `transition.py`, `android.py`, `android-export.mjs`, `benchmark.py`, `forward.py`, `stage.py`, `market.sh`, `promote.sh`, `verify-server.py`, `downloads.py` and any version/hash assumptions. Preserve all failed logs. Recompute identical-renderer reuse counts if plugin changes affect them. Rerun Chromium and WebKit V11→SDK 1.0 profile transitions, approval cancellation, offline reopen, unchanged PNG identity, geometry and Unicode content.
6. **Full workflow matrix.** Staged `release-tests.py` runs 28 Chromium, 27 WebKit, 3 core, 3 Linux and 6 real-backend workflows. Use fresh alphanumeric labels. Verify each log header matches the tested commits and ends with `exit 0`; inspect individual failures even if the outer shell returned success. Rerun Electron `e2e.mjs --desktop`, real Chromium `storage-pressure.mjs`, native packed plugin consumers in both engines, high-density image cases, 20,000-element boards and crash/legacy repair. Run headed Chromium in isolated DBus/Xvfb/xfwm4 with Orca `-u DIR --debug-file FILE --debug`; inspect actual `SPEECH OUTPUT:` for dialog names, menus, focus and editor controls. DOM accessibility snapshots alone are insufficient.
7. **Android.** Repeat reduced-memory debug checks on the final renderer, 24-PNG native export/cancellation and repeated reopen. Add Android IME/selection and simulated private-store eviction/recovery. Run `device.sh signed` only after debug tests: it replaces the disposable debug app and checks the signed V11→V12 in-place upgrade, unchanged first-install time and non-debug flags. Verify one signer, preserved permanent identity, 16 KiB ELF/ZIP alignment and zero bundled plugins. The prior signed upgrade evidence applies to the superseded candidate. No physical device was available; the emulator used ARM translation and 4 KiB pages.
8. **Performance.** Run idle, serial, paired baseline comparisons in both orders. Do not run `live.sh` or any other Compose reset concurrently. Use fresh labels and the final pinned `benchmark.py`, for example:

   ```bash
   python3 -B "$BASE/benchmark.py" "$ROOT" 41 records paint measure cleanup timing varied rapid jitter --reset-test-project
   python3 -B "$BASE/benchmark.py" "$ROOT" 42 jitter rapid varied timing measure --reverse --reset-test-project
   ```

   Recompute matched sample counts, median/p95, first peer frame, settled versions, geometry, late writes, idle traffic and memory/listener retention with `verification/sdk-v11/{strokes,rapid}.py`. Delivery acknowledgement is a sync barrier; measure actual peer rendering independently. `verification/sdk-v12/*-26.log` and `*-27.log` are earlier-candidate baselines only.
9. **Acceptance.** Create a strict validator and evidence-linked scorecard in the new evidence directory, using `verification/sdk-v11/accept-live.py`, `SCORES.md` and `verification/sdk-v12/PLAN.md` as references. Verify identities, stage trees, complete CI jobs, exact artifacts and ZIP contents, measured performance and convergence, full tests, AI round trips, migration, rollback rehearsal and production readiness. Generate `accepted.log` only on success. Never manually write a pass marker.

For comparison only, the unfinished **pre-AI** label-34 run can be continued from `$SUITE` with new labels:

```bash
cd "$SUITE"
python3 -B release-tests.py chromium 35 autosave-race lifecycle bulk
python3 -B release-tests.py desktop 35 linux-blank linux-autosave
python3 -B release-tests.py webkit 35
node transition.mjs
node transition.mjs --webkit
node storage-pressure.mjs
```

The core and six live workflows already passed on that revision. The combined AI candidate requires **all** groups again. Use `prepare.py` and `transition.py` to stage a fresh harness before rerunning against different source.

## 6. Production, rollback and downloads

**Do not run the present `promote.sh`.** It still references the superseded `sdk1-nQbaVn0o` stage, older SHAs, images and override tag. The new native-save staging directory `/data/hashieh/rollback/sdk1-XbzDwN2T` contains staged images only. No live switch occurred. The current staging method swaps web/mobile assets over stock backend `2026.12.20-canary.903`. A delegated AI protocol change requires a tested backend build, compatible image rollout, CI coverage and rollback for that backend as well. Never deploy a frontend that assumes an unshipped server feature.

- Authorized build hosts: `root@192.168.186.149` or `root@192.168.186.59`. Authorized production upgrade target: `debian@172.20.1.120`. Recheck live service/image identities, configuration hashes, disk space, selections, schema, account/session behavior and routing before action. Do not change upstream or discard any previous rollback directory.
- Create a **fresh** rollback directory for the combined release. Stage verified immutable artifacts and migration of the seven existing `web` selections, preserving the prior `android` selection and previous files for rollback. Rehearse restoring previous client, server, marketplace, configuration and selection on an isolated copy. Verify backup readback, migration compatibility, failure handling and service identity checks. Recheck `market.sh` ancestry, SHA assertions and one-shot upload guards.
- Only after acceptance, back up PostgreSQL and verify dump/readback; switch services under the deployment lock with automatic rollback. Check `https://notes.hexaops.ir/`, LAN `http://172.20.1.120:6806`, admin `http://172.20.1.120:8789`, mobile/deep links, worker, sessions, AI, health, every package and asset, and `/plugins/`, `/web/plugins/`, `/v9.1/plugins/`. Run public Chromium/WebKit installs, drawing and offline restores. If a temporary build-host relay is needed, preserve public TLS hostname verification and close it afterward.
- Keep `betteraffine-downloads` on `0.0.0.0:8798` running. Preserve **all 40** existing downloads and their inodes. Manifest SHA-256 before V12: `ba3fa65d438947d20c71ba0885df08207213b71806116bd404b3ef663ad8d72f`. Preserve `~/.local/share/betteraffine-signing/` and its file permissions permanently. Never put signing credentials in logs, the repository or this file.
- Publish exactly four **final** packages after confirmed deployment using the updated locked `downloads.py check`, `publish`, then `verify`. Confirm all 44 full SHA-256 results plus HTTP 200 and 206 from `http://172.20.1.110:8798/` and `http://172.20.2.100:8798/`. Keep the server identity and historical files unchanged.

### Native-save comparison hashes — unpublished

| Item | SHA-256 |
|---|---|
| Catalog | `57a071e83af9d35faaf975b40def465fbc5e588fb70252c06dffe3149e7946c7` |
| Excalidraw 1.6.0 ZIP | `9d7ab9ff0a1c8a97784f8ea8fc0ea0d5c032759d2f740d01e2dd3d963cb04b0b` |
| Signed ARM64 APK | `1293c5c1976b2f78c5a3b1429e53f00b68d961ff8ade88303e952a23265ec761` |
| Linux x64 AppImage | `68020ff26caf5d37fe99d20bbe5f71cb57ca57b51465e160f35e23ba563cebab` |
| Linux x64 deb | `399b29b54bc73b52661354be7f4baa032dacaaaa2d09a20c5cc08d1287e4bdcd` |
| Linux x64 tar.gz | `8cc4e7ac308c90b3dd70b3ac42410c1f14d7c16e9661226fb3673d468995fef8` |
| Staged web/mobile image | `f4e9863fa0d41ab80058f9e1e5b532df8ca9807e96dacf0c27b3332333ac13a4` |
| Staged marketplace image | `0b7bcb495b334c1ce9e3a0c09025c589321eb01be4b78a91abef1d3df8a0a696` |

## 7. Final review, cleanup and reporting

The last provisional assessment was **112/120**: installation/updates 9, independence 10, commands/selections 9, document access 10, storage 9, interoperability 10, developer experience 9, performance tooling 10, custom blocks 9, native UI 9, collaboration 9 and Edgeless 9. These are historical estimates. Reassess each area on API, real consumer, failure handling, upgrade and operational breadth, 0–2 each. Report AI separately. Any known data-loss, unauthorized installation or incompatible-upgrade failure blocks release.

- Update `verification/README.md` and `verification/sdk-v11/README.md` to reflect production 1.5.5 before V12; distinguish V11, superseded V12 measurements and the actual final release. Record commit links, exact reproduction commands, counts and limitations, including physical Android and native Windows/macOS coverage. No native Windows/macOS signing or testing was available.
- The disposable Compose project was `hashieh-test-d391cb9b-9d04-42c1-9cc7-2a0a89cd9546` on the `.149` build host, loopback `33119`, socket `/tmp/opencode/ba-v11-d391cb9b.sock`. The emulator was `emulator-5586`, isolated ADB `5169`, test directory `/var/tmp/ba-check-Nh7rqjSR` per `emulator-16.txt`. Recheck ownership and live state before reuse or removal. These resources were left for resumption. Clean up only project-owned disposable runners, tunnels, worktrees, timing assets and scratch data after preserving evidence. Do not touch unrelated `/tmp` contents, permanent keys, download server or rollback material.
- The user requested full Cortex removal at the end. `betteraffine` and `betteraffine-fork` were retired; last observed indexes had zero symbols/edges and no active project domains. Registrations, aliases, history and retirement metadata may remain. Automatic capture can recreate facts. After final commits, disable capture for these two projects, neutralize remaining project-specific markers where supported and verify what is still visible. The exposed CLI/MCP lacked a permanent purge. An administrator must remove both registrations, aliases, history including invalidated facts, indexes and retention copies as appropriate. Do not claim permanent deletion without verification or purge unrelated device data.

**Resume point:** use the active AI worktrees and latest source checkpoint in `verification/ai/PLAN.md`. Finish remaining chat accessibility, live AI/backend and mobile/device checks, then every upgrade, release, performance and operations gate in this handoff. Keep V11 serving users until the combined release meets the full checklist.
