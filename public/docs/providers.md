# Providers & BYOK

Compare cloud Providers and opt-in local Docker containers, then configure cloud credentials in the browser or over HTTP.

Guide 03 (Getting started). Canonical page: https://kubik.my.id/docs/providers

## Supported Providers

Hosted Kubik offers Daytona, Blaxel, InstaBox, Boxd and Luxor (kind real). Standalone clients and self-hosted Convex deployments can also enable Docker (kind local).

**Verified provider size tables from packages/sdk/src/providers/catalog.ts**

| Provider ID | SDK or API | Sandbox Sizes | Default rate & billing model | Capabilities |
| --- | --- | --- | --- | --- |
| daytona | @daytonaio/sdk | small to large | $0.0666/hr (allocated) | ports, pause, background |
| blaxel | @blaxel/core | small to medium | $0.0830/hr (allocated) | ports, background |
| instabox | @insforge/instabox-sdk | small to large | $0.0340/hr (allocated) | ports, pause, background, gpu |
| boxd | @boxd-sh/sdk | small to xlarge | $0.2060/hr (active-cpu) | ports, pause, background |
| luxor | @luxorai/sandbox | small to xlarge | $0.0666/hr (allocated) | ports, pause, background |
| docker | Docker Engine API | small to xlarge | $0/hr (allocated) | background |

Every Run, Race and Session can request a minimum Sandbox Size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). Each Provider's size table lists the vCPU, memory and hourly price it gives at each size, and routing uses only Providers that meet the request. Without a size, a Provider uses its default entry. GET /v1/providers returns each Provider's sizeTable and imageKind (oci, provider-template or none).

imageKind says how a Provider boots images. Daytona, Boxd and opt-in Docker have imageKind oci and can boot Custom Image Sessions from pinned public images. Blaxel, InstaBox and Luxor are provider-template: they use Provider-managed templates and are skipped for Custom Images. Blaxel cannot run a generic public image without a template built from its sandbox base image. A Custom Image Session routes only to oci Providers, combined with any size filter, and returns 422 image_unsupported when none is available.

A Luxor workspace that has never purchased credits can only reach common developer services, so commands that download from other hosts fail there.

## Local Docker

> **Warning: Use Docker for trusted workloads**
> Each container shares the Docker host kernel and lacks VM isolation. Pin the Provider to docker to keep execution local. Automatic routing can send unpinned requests to paid cloud Providers.

Set KUBIK_DOCKER_ENABLED=1 in the Standalone process or self-hosted Convex deployment. The Standalone SDK also accepts createKubikClient({ docker: true }). DOCKER_HOST overrides the daemon endpoint and KUBIK_DOCKER_IMAGE overrides the default image. Neither enables Docker on its own. Docker has no BYOK header.

Docker defaults to small (1 vCPU and 2 GB). Bash Runs and Sessions use debian:bookworm-slim, Python Runs use python:3.12-slim and Node Runs use node:22-slim. An explicit Session image takes priority over the default. The Engine pulls missing images on first use.

## Provider keys (BYOK)

When deployment-level shared budgets are exhausted or you want isolated billing, enter your own credentials in the header BYOK drawer. Keys remain strictly in browser sessionStorage and travel per request directly into Convex Node actions with byokOnly: true (never written to Convex tables, run logs, or scheduled action arguments).

- **Strict byokOnly barrier:** When BYOK credentials are active for a request, adapters refuse to fall back to shared server environment variables.
- **Visibility default:** BYOK runs and sessions default to visibility: "private" under workspace owner isolation so other visitors cannot read logs or touch your sandboxes.

## BYOK HTTP headers

Pass stateless BYOK headers on HTTP API requests directly or via the byok option in @kubik-dev/sdk. Self-serve keys with sessions:demo scope require at least one complete provider credential set via X-Kubik-* headers to create real-provider Sessions.

**Allowed CORS BYOK headers parsed by convex/http.ts**

| Header name | Provider | Required pair / notes |
| --- | --- | --- |
| X-Kubik-Daytona-Key | daytona | Single API key |
| X-Kubik-Blaxel-Key | blaxel | Must be paired with X-Kubik-Blaxel-Workspace |
| X-Kubik-Blaxel-Workspace | blaxel | Workspace slug matching Blaxel key |
| X-Kubik-Instabox-Key | instabox | Single API key |
| X-Kubik-Boxd-Key | boxd | Single API key |
| X-Kubik-Boxd-Region | boxd | Optional region override alongside Boxd key |
| X-Kubik-Luxor-Key | luxor | Single API key |

## Non-root sandbox & adapter notes

- **Daytona:** Explicitly passes apiUrl and otelEnabled: false; pre-creates parent directories on uploadFile and checks remote byte counts before download.
- **Blaxel:** Resets SDK credential state on dispose and wraps credential mutations inside try/finally.
- **InstaBox:** Runs machines as uid=1000(user) with home /data/home and world-writable /tmp. Prefer /tmp/... over /workspace/... for portable scripts.
- **Boxd:** Uses machines.fs binary transfers and POSIX-safe base64 shell piping for archive packing, checking remote file sizes prior to transfer.
- **Luxor:** Uses @luxorai/sandbox with an explicit key and baseUrl, sizes from small to xlarge, user tenki for /tmp file access, and session.close() on every end path. Sessions enable inbound traffic for public Preview URLs. Runs keep inbound disabled. Existing Sessions with inbound disabled return 422 preview_unsupported. Shared key LUXOR_API_KEY; per-request key X-Kubik-Luxor-Key.

## Provider behavior for Preview URLs

The Kubik HTTP API sends Cache-Control: no-store on 200 preview responses.

- **Daytona:** Auto uses signed access. Explicit public access enables public access across the entire sandbox.
- **Blaxel:** Auto uses signed access. Private and public ports use distinct Preview URLs. The signed expiry comes from the Provider.
- **InstaBox:** Auto uses signed access and rotates the port token with rotateToken: true, invalidating earlier signed links for that port. A signed link returns a 303 redirect with a cookie. Browsers handle it automatically. Programmatic clients must retain the cookie across the redirect. Ports below 1024 and reserved desktop or Orca control ports return 422 preview_unsupported.
- **Boxd:** Preview URLs are public. After creation, proxy DNS can take about 18 seconds to resolve.
- **Luxor:** Preview URLs are public and have native expiry. The ports capability is available on newly created Sessions.
- **Docker:** Docker publishes no host ports and has no Preview URLs. Require ports when you need a link.

## Run Explanations

Finished Runs in Mission Control and the landing page Quick Run result can request a Run Explanation written by Nebius Token Factory using the model from NEBIUS_MODEL_ID. If that model does not start answering, the call is retried once on NEBIUS_FALLBACK_MODEL_ID when set, and the badge names the model that answered. The answer is saved once per Run and reused for every viewer; failed calls are not saved and can be retried. Limits are 10 per hour and 30 per day per owner, 2,000 per day globally, and a daily USD cap set by EXPLANATION_DAILY_BUDGET_CAP_USD (default 2.00). The Explain control is hidden when NEBIUS_API_KEY or NEBIUS_MODEL_ID is missing.
