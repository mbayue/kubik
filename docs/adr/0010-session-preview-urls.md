# Session Preview URLs use Provider port exposure

A ready Session can expose a listening port (integer `1..65535`) as an HTTPS Preview URL. The owning API key can call `POST /v1/sessions/:id/preview`, and the Session owner can use Mission Control. The SDK exposes `session.getPreviewUrl(port, options?)` in Remote and Standalone modes, and MCP exposes `kubik_get_session_preview`. BYOK Sessions require credentials for their selected Provider.

Kubik limits authorized preview requests to 20 per minute per API key or Mission Control owner before contacting the Provider. HTTP 429 responses include `details.retryAfterMs`. All adapters validate that Provider Preview URLs use HTTPS.

## Access modes

- `auto` is the default. It returns signed access on Daytona, Blaxel and InstaBox, and public access on Luxor and Boxd.
- `signed` requires a tokenized link. Anyone with the link can use it while valid. Public-only Providers return `422 preview_unsupported`.
- `public` asks for an unauthenticated link. On Daytona this calls `setPublic(true)` for the entire sandbox, so the setting affects ports beyond the one requested.

`ports` is the routing capability for port exposure. The response always reports the actual `access` and includes `url`, `port` and `expiresAt`. The TTL defaults to 900 seconds and is clamped to `60..3600`, then capped to the remaining Session lifetime even when it is below 60 seconds. Providers with native expiry return epoch milliseconds. Links without native expiry return `null` and last for the Session lifetime. Session close or kill removes previews. There is no separate preview revocation endpoint in v1.

## Token handling

Kubik does not persist raw Preview URLs or tokens in the database or logs. The HTTP API sends `Cache-Control: no-store` on `200` preview responses. Mission Control holds the URL in local React state and clears it when the Session, port or access mode changes, or when the Session leaves `ready`.

Redaction is handled by `convex/providers/sentry.ts` for backend Sentry events, `convex/http.ts` for HTTP errors, `src/lib/sentry.ts` for frontend Sentry events, and `packages/mcp/src/redact.ts` for MCP output. `workers/mcp/src/handler.ts` delegates redaction to `@kubik-dev/mcp`. These helpers cover the `bl_preview_token` and `_token` query parameters and preview-token headers such as `X-Daytona-Preview-Token` and `X-Blaxel-Preview-Token`. Daytona and InstaBox also embed token labels in preview subdomains. Kubik protects those labels by keeping Preview URLs out of storage and logs.

## Provider behavior

- **Daytona** computes signed expiry from the issue time and effective TTL because the preview API does not return an expiry timestamp.
- **Blaxel** uses distinct private and public preview names. The token API returns the expiry as an ISO 8601 string at runtime. The adapter parses it to epoch milliseconds.
- **InstaBox** rejects ports below 1024 and reserved desktop or Orca control ports. Requesting signed access rotates the port token with `rotateToken: true`, invalidating previous signed links for that port. A signed link responds with a 303 redirect to the tokenless URL and sets the `__Host-instabox_port_auth` cookie. Browsers follow the redirect with the cookie. Clients that drop it get HTTP 401.
- **Boxd** creates an unauthenticated proxy and resolves its domain through the proxy list. DNS propagation took about 18 seconds in the probe.
- **Luxor** creates Sessions with `allowInbound: true` so they can expose public ports. Runs keep `allowInbound: false`. Older Sessions created with inbound disabled return `422 preview_unsupported`.

## Live probe on 2026-12-24

All five Providers returned HTTP 200 and the expected nonce from a real listener on port 8787 using `auto` and a requested TTL of 300 seconds. The probe used the adapter source and sent no Provider auth headers. It followed the InstaBox redirect with the issued cookie and retried Boxd while DNS propagated. Hosts below omit all query tokens.

| Provider | Host                                                              | Access | expiresAt                | HTTP                         | Boot seconds | Probe seconds | Result |
| -------- | ----------------------------------------------------------------- | ------ | ------------------------ | ---------------------------- | ------------ | ------------- | ------ |
| daytona  | `https://8787-[REDACTED].daytonaproxy01.net`                      | signed | 2026-12-24T11:55:45.435Z | 200                          | 3.1          | 1.0           | PASS   |
| blaxel   | `https://df53401e663ffd9ace6a4cbd75cae8dc.preview.bl.run`         | signed | 2026-12-24T11:57:27.868Z | 200                          | 1.3          | 1.0           | PASS   |
| instabox | `https://8787-[REDACTED].instabox.tech`                           | signed | null                     | 200 (303 redirect to cookie) | 8.9          | 2.7           | PASS   |
| boxd     | `https://kubik-p-8787.kubik-13176110-1-dca1189f.boxd.sh`          | public | null                     | 200                          | 2.9          | 17.9          | PASS   |
| luxor    | `https://5rikcrn2lbvroo5xbmg7jgij4rynvdhq--2hi7er.us.sb.luxor.sh` | public | 2026-12-24T11:59:07.510Z | 200                          | 1.3          | 0.8           | PASS   |
