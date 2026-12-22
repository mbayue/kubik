# Kubik Design Direction

## Identity & Voice

- **Product:** Kubik (`kubik.my.id`), a real-time Sandbox Router, Side-by-Side Race Playground, and Mission Control console for developers and coding agents.
- **Core Print-Lab System:** Pairs warm paper, crisp `1px` hairlines, cobalt ink, and an interactive isometric halftone-dither cube (`CoreSculptureCanvas`) on `/` with matching structured print-lab workspaces on `/console`, `/race`, `/routing`, and `/docs/*`.
- **Copywriting:** Concrete, operator-facing language describing real behavior. Never use AI marketing buzzwords, fabricated statistics or testimonials, decorative emojis, or em dashes in UI copy or `<title>`. Use sentence case for page headings, buttons, and descriptions, reserving uppercase `JetBrains Mono` strictly for compact numbered kickers and panel titles.

## Dual-Theme System (Core Light Default with Dark Alternative)

- **Light theme (default):** Warm paper `--core-paper` (`#F7F7F2`), recessed surface `--core-surface` (`#EFEFE9`), dark ink `--core-fg` (`#131519`), muted ink `--core-mute` (`#525559`), cobalt accent `--core-accent` (`#193FDE`), hairline `--core-line` (`rgba(23, 29, 39, 0.22)`).
- **Dark theme:** Deep ink `--core-paper` (`#0D1017`), surface `--core-surface` (`#131823`), pale ink `--core-fg` (`#F3F4EF`), muted ink `--core-mute` (`#A5ADBD`), light cobalt accent `--core-accent` (`#7C9BFF`), hairline `--core-line` (`rgba(214, 224, 255, 0.20)`).
- **Dedicated Dark Surfaces:** Command bars (`.core-prompt` with `#3658FF` / `#2949F2` / `#4262FF` cobalt action button) and streaming output / SDK code panels (`.core-terminal` with `--terminal-bg`, `--terminal-fg`, `--terminal-muted`, `--terminal-ok`, `--terminal-warn`, `--terminal-err`) keep dark monospace contrast in both Light and Dark themes.
- **Zero-Flash Theme Switching:** Synchronous `<head>` bootstrap script (`/theme-init.js`) sets `.dark` and `data-theme` on `<html>` before first paint; toggling adds `.theme-switching` briefly to prevent color-transition flashes.

## Liveliness & Composition

- **Landing page (`/`):** Pairs a left-aligned Geist display headline (`One command. Any sandbox.`), policy-overridable command runner (`.core-play` + `.core-prompt`), inline live route readout, and collapsible `Presets, pin & BYOK` / `Live output` controls with the isometric halftone-dither sculpture (`CoreSculptureCanvas`, highlighting active routing layer `0`, `1`, or `2` and animating a vertical scan sweep on execution). Below the fold follows numbered asymmetric bands (`01 / Fleet & leases`, `02 / Parallel racing`, `03 / TypeScript SDK`). Controls stack above the illustration on mobile.
- **Workspace (`/console`, `/race`, `/routing`, `/docs/*`) & `ByokDrawer`:** Opens straight into live telemetry inside the unified `.core-wrap` (`89%`, max `1600px`) grid framed by persistent `TopNav` and `AppFooter`:
  - Workspace header (`border-b border-[var(--core-line)]`): `.core-kicker` (`01 / Mission control`, `02 / Race playground`, `03 / Routing & SDK`), `.core-workspace-h1`, concise description, and a compact right-aligned `.core-panel` tabular summary (budget/leases, active strategy, or HTTP endpoint).
  - Mission Control (`/console`) segmented view & Mode B+ ownership: `.core-segment` toggle switches the feed and inspector cleanly between ephemeral `Runs` and stateful `Sessions` (with `Start 2-minute demo session`, live TTL countdown, attached commands, and file/archive transfer guidance). Public demos render `Read-only` when viewed by other users while owner-scoped runs/sessions display `Private` badges and unlocked kill controls.
  - Routing & SDK (`/routing`): includes live workspace candidate ordering, `Private` / `Public` API key scope badges (`runs`, `sessions:demo`, `sessions`), a `Sessions` SDK quickstart tab (`kubik.sessions` with `await using`), and the operator `npx convex run apiKeys:internalCreateApiKey` CLI snippet box.
  - Routing label helper (`src/lib/routingLabels.ts`): use `formatPolicyLabel` whenever displaying a Routing Policy strategy or stored `policyUsed` (`fastest` -> `Fastest`, `cheapest` -> `Cheapest`, `failover_chain` -> `Failover chain`, `race` -> `Race`, `pinned:<id>` -> `Pinned to <Provider name>`) and `formatBootStallFallback` for boot-stall failover timings so every view uses one name per concept.
  - Structural panels (`.core-panel`): `8px` radius, `1px` `--core-line` borders, `--core-surface` fill, `.core-panel-head` with uppercase `12px` mono `.core-panel-title` in `--core-accent`.
  - Command prompts (`.core-prompt`): shared between `/` hero, `QuickRunBar` on `/console`, and `RacePlayground` on `/race`.
  - Selection & fault controls (`.core-chip-btn`, `5px` radius): cobalt tint/border/text (`--core-segment-active-*`) for active state, high-contrast `--status-err` outline/text (`data-tone="danger"`) for injected faults.
  - Sandbox Size controls: a `Select` (paper fill, `6px` radius, `min-h-11` on mobile) in the run bars, Race Playground and demo Session launch. In the run bars (landing page, `QuickRunBar`, Mission Control), `xlarge` shows a `needs BYOK` hint and stays disabled until BYOK keys are set. Race Playground and demo Session launch always use shared keys, so their selects stop at `large` and don't list `xlarge`. Each Provider fleet card shows its named supported size range (for example `Sizes: small to large`, with exact vCPU/GB in the tooltip and no en dash) in the same mono metadata row as active leases.
  - Primary/secondary buttons: `.core-cta` (high-contrast inverted paper/ink fill, `6px` radius) and `.core-btn-secondary` (`1px` hairline border, `6px` radius, `var(--font-sans)`); add `data-size="sm"` on `.core-btn-secondary` for `36px` toolbar buttons (`44px` on mobile) matching `.core-chip-btn`, `.core-segment button`, and `Select`; `data-tone="attention"` tints a secondary button for a failed or failover Run (Run Explanation's Explain button).
  - Card grids inside `.core-panel` (Provider fleet and its skeleton): `grid-cols-1 md:grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))]` with `-mr-px -mb-px` on the grid and `shadow-[inset_-1px_-1px_0_var(--core-line)]` on each cell, so 5 cards fit on one row from `1280px` and collapse to compact single rows under `768px`. A `gap-px` grid over a `--core-line` background shows a gray block when the last row is short.
  - Slide-over `ByokDrawer`: `--core-surface` panel, `--core-paper` inset security notice and inputs, escaped cleanly with `Escape` or `Close`.

## Typography

- **Display & UI:** `Geist Variable` (`@fontsource-variable/geist`) across the `Kubik` wordmark, hero/workspace headlines, buttons, labels, and tabular numeric metrics (`font-variant-numeric: tabular-nums` for latencies, costs, and counts; zero `< 13px` interactive or hero body text above the fold).
- **Monospace:** `JetBrains Mono Variable` (`@fontsource-variable/jetbrains-mono`) / `JetBrains Mono` strictly for `$` command prompts, `12px` uppercase `.core-kicker` / `.core-panel-title` markers, `11px` figure metadata (`Fig. 01 / Routing`), `sandboxRef` IDs, terminal logs, and SDK / `curl` code blocks.

## Layout, Navigation & Components

- **Shared Header & Footer (`TopNav` + `AppFooter`):** Sticky translucent `core-header` (`Skip to content`, `Kubik` wordmark with geometric isometric emblem, links across `/` / `#providers`, `/console`, `/race`, `/routing`, `/docs`, `BYOK` drawer trigger, Light/Dark theme toggle, and `Open console` CTA on `/`), paired with `AppFooter` across every route inside `.core-wrap` so horizontal alignment never jumps during navigation.
- **Component Discipline (`shadcn` Base UI `base-nova`):**
  - Use Base UI `render` props (never `asChild`), explicit `items` on `Select`, hairline dividers inside `.core-panel` rather than nested card-in-card borders, and aligned corner radii (`5px` badges/chips, `6px` buttons/inputs/selects, `8px` panels/alerts/terminals).
  - Zero synthetic pulsing dots, zero fabricated metrics, and explicit loading, empty, and error states on every Convex-backed data view.

## Motion & Accessibility

- **Transitions:** Explicit property transitions only (`160ms cubic-bezier(0.22, 1, 0.36, 1)`). Never use `transition-all`. Honor `@media (prefers-reduced-motion: reduce)` across both CSS and `CoreSculptureCanvas` `requestAnimationFrame` loops.
- **Contrast, Keyboard & Mobile Reflow:** Every text pairing passes WCAG AA (`>= 4.5:1` body, `>= 3:1` UI/large text) across both Light and Dark themes (verified programmatically including dark hover `#4262FF`), visible `:focus-visible` outlines (`>= 3:1` contrast), logical Tab order, `Escape` dialog dismissal, zero horizontal overflow across `1440x900` and `390x844`, and `>= 44px` mobile tap targets.
