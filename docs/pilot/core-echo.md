# Core sign-in for personal EchoFlow drafts

Private pilot, disabled by default. No publishing, asset upload, provider connection, spend, new membership or subscription. An approved member or editor can open one existing customer brand, save a personal caption, revise it and close drafts. The full EchoFlow publishing product and its Atlasium workspace remain separate.

## Boundaries

- Only `/auth/atlasium/start`, `/auth/atlasium/finish`, `/auth/atlasium/logout` and `/atlasium/workspace` participate. A pilot cookie is ignored by the legacy application. Never redirect a customer to the shared editor.
- The product server fixes the Core UI, Core API and EchoFlow HTTPS origins. The browser cannot supply a destination, account or workspace. The only accepted product destination is `home`.
- EchoFlow generates browser state and an S256 proof. A host-only Secure HttpOnly cookie holds the state and verifier for three minutes. Only this transient cookie uses SameSite=None so the cross-site form POST can carry it. The callback requires the exact configured Core origin, exactly one code and state, and a successful server exchange. The Core form document must use an origin-preserving policy such as `strict-origin`. A missing or null Origin is rejected.
- The server-only JSON exchange posts to `/v1/core/connect/echoflow/exchange`. The paired Core implementation consumes the short-lived code once and rechecks the current identity and approved EchoFlow seat. The worker requires the exact returned subject, workspaceId and accountId to match one active local grant. Signing in alone creates no rights.
- The draft session uses a separate host-only Secure HttpOnly SameSite=Lax cookie, a five-minute maximum lifetime and only a digest in the pilot database. Every read or write checks grant expiry, revocation, membership, customer workspace and active brand. Saves require the current draft revision, EchoFlow origin and session-specific form value. Closing drafts invalidates all tabs using that session.
- If access changes in Core alone after exchange, the current draft session can persist for up to five minutes. Revoke the local grant at the same time or suspend the pilot. Production rollout needs coordinated revocation and logout. Clean expired session rows as part of pilot teardown. Do not log request bodies, authorization headers, cookies or draft text.

## Isolated verification

Use a dedicated private deployment with a separate D1 binding named `CORE_ECHO_DB`. Never alias the publishing database or connect the pilot host to live upload or publishing credentials. In a disposable database use the original `drizzle/0000_fast_thaddeus_ross.sql` schema followed by `docs/pilot/core-echo.sql`. The overlay contains no accounts, grants or fixtures. It is intentionally outside automatic migration discovery.

The database must contain independently confirmed non-owner member or editor seats and an active brand in a customer workspace with prefix `workspace_customer_`. A reviewed, time-limited mapping in `core_echo_grants` pins one subject, Core workspace, product account, EchoFlow workspace, local user and brand. Time values are milliseconds since epoch. Use distinct immutable grant IDs. Keep expiry at or before the corresponding Core consent and draft-seat expiration. Retire old grants instead of reassigning identities. There is no web route to write grants. Do not copy fixture data into a hosted database.

The disabled-by-default switch is `ATLASIUM_ECHOFLOW_PRIVATE_CONNECT` on both servers. The shared configuration uses `ATLASIUM_CORE_FRONTEND_URL`, `ATLASIUM_CORE_API_URL` and `ATLASIUM_ECHOFLOW_PUBLIC_URL` as fixed HTTPS origins. The server-only `ATLASIUM_ECHOFLOW_EXCHANGE_SECRET` is a separate 48–256 character base64url service credential. Core separately requires `ATLASIUM_ECHOFLOW_DRAFT_BINDINGS_JSON`. No configuration values or grants are included here.

## Tests

With Node 24, run `node --test tests/core-customer.test.mjs` for the isolated database, approved-seat and personal draft checks. The tests use an in-memory database and a simulated Core exchange.

With Playwright, Chromium and OpenSSL available, run `node scripts/verify-core-customer-browser.mjs`. Optionally set `CORE_PILOT_CHROMIUM` to a local Chromium executable. The browser test uses two independent HTTPS loopback origins, a temporary self-signed certificate, simulated Core responses and no external destinations. It verifies the form POST, private caption save, reload, layout and logout at 360 and 1280 pixels.

Before a hosted pilot, build the full worker, run its existing suite, verify the assigned private hostname permits the intended Core handoff, and repeat the browser flow against the matching staging Core build with approved test seats. Verify a refused account remains outside the pilot. To stop, disable the switch on both sides, invalidate pilot sessions in the dedicated database and preserve the existing publishing deployment.
