# Sandbox Sizes Are Named Minimums Routed Through Per-Provider Size Tables

Runs, Races and Sessions ask for a **Sandbox Size** (`small` 1 vCPU / 2 GB, `medium` 2 / 4, `large` 4 / 8, `xlarge` 8 / 16) instead of raw vCPU and memory numbers. A size is a minimum: each Provider declares in the catalog, for each size, the vCPU and memory it actually gives and the hourly price at that size, or that it can't serve the size. Routing drops Providers that can't serve the size before the Routing Policy ranks the rest, and prices candidates at the size each one gives. When no Provider fits, Kubik refuses with `size_unsupported` and lists which Providers serve which sizes; it never quietly gives a smaller size. A size counts as supported only after the probe script has created a real sandbox at that size and measured it.

## Considered Options

- **Raw `vcpu` / `memoryGb` / `diskGb` minimums (Sandcovery, sandboxRouter style):** more flexible, but most Providers sell fixed steps (Boxd 1:4 classes, Blaxel CPU set by memory, InstaBox one fixed 4 / 8), so arbitrary pairs mostly route to one Provider or none, and each adapter would need its own size resolver.
- **One pricing formula (`vcpu × rate + GB × rate`):** wrong for Blaxel (bills memory only), Boxd (bills CPU time used) and future routers such as Sandcovery that set their own prices, so the price is stored for each size.
- **Exact sizes:** easier to compare in a Race, but would leave most Providers unable to serve most sizes.

## Consequences

- Adding a Provider means filling in its size table, declaring how it takes images (`oci`, `provider-template` or `none`), and running the probe. A catalog check test fails any Provider whose table is missing, below a size's minimum, unpriced or unprobed.
- Prices come from the code catalog at routing time, not the seeded `providers` rows, so routing and charged cost read the same numbers.
- In a Race, the lanes ask for the same size but may get different sizes (for example `large` is 4 / 16 on Boxd and 4 / 8 on Luxor). Each lane shows the size it got.
- Shared-key Sessions boot only when today's spend plus their worst case (price at size × TTL) fits the daily Sessions cap. Website visitors without BYOK can use up to `large`.
- Custom Images (Sessions only) route only to Providers that accept public image references. If an image lacks the tools Kubik needs inside the sandbox, the Session fails as `setup` and does not fail over.
