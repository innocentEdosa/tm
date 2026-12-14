# Messaging (SMS / WhatsApp) — adding a provider

The authentication code (`src/tenant-auth/`) never imports a vendor. It calls `sendAuthCode()` in
`registry.ts`, which picks an adapter from `SMS_PROVIDER` / `WHATSAPP_PROVIDER`. To add a provider
(e.g. AWS SNS, Termii):

1. Create `src/messaging/<vendor>-provider.ts` exporting a class that implements `MessageChannelProvider`
   (`types.ts`): `name`, `isConfigured(channel)` (credentials present, **no network call**) and
   `sendAuthCode(message)`.
   - The message is semantic (`code`, `ttlMinutes`, `to` in E.164, `channel`). Render it however the vendor
     needs — free text (`renderAuthCodeText`) or an approved template + variables (see `zoho-cpaas-provider.ts`).
   - Throw `MessageDeliveryError` on any failure. Never return success unless the vendor accepted the message,
     and never put the code in an error message or log line.
2. Register it in `FACTORIES` in `registry.ts` (one line).
3. Document its env vars in `apps/api/.env.example`.
4. Add a unit test next to `tests/unit/messaging-providers.test.ts` (stub `fetch`, assert request shape and
   that errors never contain the code).

Nothing else changes: not the routes, the `login_codes` table, the rate limits, or the web app.

Safety rails already in place: the mock provider only runs with `ALLOW_MOCK_MESSAGING=true` and refuses when a
Railway/Heroku marker variable is present; WhatsApp is hidden until `WHATSAPP_ENABLED=true`; an unconfigured
channel returns 503 and can't be enabled by a tenant admin.

## Invitation text ("you were added — verify your number and set your password")

Separate from auth codes: `sendInviteMessage()` / `canSendInvite()` in `registry.ts`. The text is free-form
(`renderInviteText` in `types.ts`, kept inside one 160-character segment), so only providers that implement
the optional `sendInvite()` can send it — Twilio, Termii and the mock. Zoho CPaaS is template-only and
doesn't, so with `SMS_PROVIDER=zoho` the invite is reported as `unavailable` (the member is still created;
an admin can resend once a capable provider is configured).

The link (`/i/<10-char code>`, 3 days) is created by `tenant-auth/invite-links.ts` and redeemed by
`tenant-auth/invite-routes.ts`; opening it sends nothing — the member must press "Send code".
