# Kubik Design Direction

## Identity & Voice

- **Product:** Kubik (`kubik.my.id`), a real-time Sandbox Router, Side-by-Side Race Playground, and Mission Control console for developers and coding agents.
- **Transit map:** Kubik routes a command to a sandbox the way a transit map routes a rider. Every Provider is a line with its own color and a two-letter cube tile, a Run travels along its line, and the interface around it looks like station signage: one yellow, black ink, plain white boards, highway lettering.
- **Copywriting:** Concrete, operator-facing language describing real behavior. Never use AI marketing buzzwords, fabricated statistics or testimonials, decorative emojis, or em dashes in UI copy or `<title>`. Use sentence case everywhere. No numbered or uppercase kickers above headings.

## Color

Tokens live in `src/index.css`. `src/lib/theme.ts`, `public/theme-init.js` and the `index.html` boot shell pin the header colors and must match (checked by `src/lib/repoGuardrails.test.ts`).

| Token             | Light (default) | Dark      | Use                                             |
| ----------------- | --------------- | --------- | ----------------------------------------------- |
| `--signal`        | `#ffcf00`       | `#ffcf00` | Sign yellow: selected controls, Run, live route |
| `--signal-ink`    | `#15171a`       | `#15171a` | The only text color allowed on yellow           |
| `--sign-bg`       | `#ffcf00`       | `#212427` | Header                                          |
| `--hero-bg`       | `#ffcf00`       | `#17191b` | Landing hero band                               |
| `--core-paper`    | `#eeefec`       | `#17191b` | Page ground, inset fills                        |
| `--core-surface`  | `#ffffff`       | `#212427` | Boards (`.core-panel`)                          |
| `--core-fg`       | `#15171a`       | `#f4f4f0` | Text                                            |
| `--core-mute`     | `#555a5f`       | `#afb4b8` | Secondary text                                  |
| `--core-selected` | `#fff4c2`       | `#3a3518` | Selected row                                    |
| `--terminal-bg`   | `#15171a`       | `#0e0f11` | Command prompts, output, code                   |

- **Yellow means "this one".** It marks the selected option, the primary action in a prompt, and the active route. Never set yellow text on a light surface, and never put white text on yellow.
- **Line colors identify Providers only.** `src/lib/providerLines.ts` owns each Provider's color and code. Each color passes `4.5:1` with the white tile letters. Never use a line color for status, and never show a line color without the Provider's tile or name beside it. A new Provider needs an entry there; an unknown one falls back to grey.
- **Status uses text color plus a word** (`--status-ok`, `--status-warn`, `--status-err`), never color alone.
- **Zero-flash theme switching:** the synchronous `<head>` script (`/theme-init.js`) sets `.dark` and `data-theme` on `<html>` before first paint; toggling adds `.theme-switching` briefly to prevent color-transition flashes.

## Typography

- **Display & UI:** `Overpass Variable` (self-hosted from `@fontsource-variable/overpass`), drawn from highway signs. Headlines are heavy (`850`) and tight. Numbers use `tabular-nums`. The `@font-face` rules in `src/index.css` override ascent and descent so capitals sit centered in buttons and tiles; import the files through those rules, not the package's own CSS.
- **Monospace:** `Overpass Mono Variable` strictly for what a person would type or a machine would print: commands, terminal output, code, `sandboxRef` ids, paths and key prefixes. Labels, metadata, timings and costs use the UI face.
- Separate inline metadata with commas or spacing. Do not use a middot.

## Signature Components

- **Route map (`RouteMap.tsx`, geometry in `routeMapGeometry.ts`):** the landing hero. Lines leave the command and turn at 45 degrees to each Provider. The active route is thick, eligible Providers are solid, ineligible ones are dotted grey. Clicking a stop pins that Provider. While a Run is active, a car travels its line. From `1280px` the map sits beside the command; below that it stacks under it with a vertical trunk.
- **Line tile (`LineTile.tsx`):** the Provider's color and code. Use it wherever a Provider is listed. Outlined (`muted`) means unavailable.
- **Failover line (`ChainLine.tsx`, `RoutingPolicyBar.tsx`):** Failover order is drawn as a vertical line through the tiles, in Attempt order.
- **Timing bar (`.time-bar`):** hatched is boot, solid is command. The Runs feed, Route Preview and Race all share this encoding, and bars in one list share one scale (`raceScale.ts`).

## Layout & Components

- **Shared chrome:** `TopNav` (skip link, wordmark, page links, `Keys` drawer trigger, theme toggle) and `AppFooter`, both inside `.core-wrap` (`89%`, max `1600px`). Below `768px` the page links move to `WorkspaceTabBar`, fixed at the bottom.
- **Boards, not bordered cards:** `.core-panel` is a borderless white board on the grey ground. Separate content inside it with space, a hairline, or an inset `--core-paper` fill. Never nest a panel in a panel.
- **Workspaces:** page title, one-sentence description and live totals at the top, then controls, then data.
- Mission Control (`/console`) segmented view & ownership: `.core-segment` toggle switches the feed and inspector cleanly between ephemeral `Runs` and stateful `Sessions` (with `Start 2-minute demo session`, live TTL countdown, attached commands, and file/archive transfer guidance). Public demos render a `Read-only` badge when viewed by other users, while owner-scoped runs/sessions keep unlocked kill controls; ownership and other routine metadata render as muted inline text rather than badges.
- Routing label helper (`src/lib/routingLabels.ts`): use `formatPolicyLabel` whenever displaying a Routing Policy strategy or stored `policyUsed` (`fastest` -> `Fastest`, `cheapest` -> `Cheapest`, `failover_chain` -> `Failover chain`, `race` -> `Race`, `pinned:<id>` -> `Pinned to <Provider name>`) and `formatBootStallFallback` for boot-stall failover timings so every view uses one name per concept. Show Provider names with `formatProviderName` (or `formatRunProviderLabel`, which shows `Auto` before routing picks one), never raw ids; show failure classes and Provider statuses with `formatFailureClassLabel` and `formatProviderStatusLabel` from `src/lib/runDisplay.ts`.
- Sandbox Size controls: a `Select` (`6px` radius, `min-h-11` on mobile) in the run bars, Race Playground and demo Session launch. In the run bars (landing page, `QuickRunBar`, Mission Control), `xlarge` shows a `needs BYOK` hint and stays disabled until BYOK keys are set. Race Playground and demo Session launch always use shared keys, so their selects stop at `large` and don't list `xlarge`. An expanded Provider fleet row shows its named supported size range (for example `small to large`, with exact vCPU/GB below it and no en dash).
- **Command prompts (`.core-prompt`):** shared between the landing hero, `QuickRunBar` and `RacePlayground`.
- **Buttons:** `.core-cta` for the primary action, `.core-btn-secondary` for others (`data-size="sm"` for toolbars, `data-tone="attention"` for a failed or failover Run, `data-tone="danger"` for destructive actions, filled on hover and on an armed confirm with `data-state="armed"`), `.core-chip-btn` for presets and filters, `.core-segment` for one-of-a-few choices.
- **CSS precedence:** the `core-` classes are unlayered, so a Tailwind utility cannot override a property they set. Use their `data-` variants or change the class.
- **Base UI (`shadcn` `base-nova`):** use `render` props (never `asChild`) and explicit `items` on `Select`. Radii are `5px` for badges and chips, `6px` for controls, and `8px` or more for boards and terminals.
- **Exception-only badges:** `<Badge>` is reserved for exceptions and attention states (`Read-only`, `Public` preview access, `New key`, `Failover`, Race winner `Fastest` / `Cheapest`). Routine metadata is plain muted text.
- **States:** every Convex-backed view has explicit loading, empty and error states. Each loading panel renders one height-reserved `<Skeleton>` block with `aria-busy="true"` and an `aria-label="... loading"` on the region, so layout does not shift.
- **Honest data:** zero fabricated metrics and zero pulsing dots.
- **One dialog:** the `ByokDrawer` slide-over is the only modal. Selectable rows are clickable across their full width.

## Motion & Accessibility

- **Motion carries state:** the route car and line changes are the only decorative-scale movement, and both follow a real Run or Routing Policy. Use explicit property transitions, never `transition-all`. Honor `prefers-reduced-motion: reduce`.
- **Contrast:** every text pairing passes WCAG AA (`>= 4.5:1` body, `>= 3:1` UI and large text) in both themes.
- **Keyboard & touch:** visible `:focus-visible` outlines, logical Tab order, `Escape` dismisses the drawer, no horizontal overflow at `390px`, `>= 44px` tap targets below `640px`.
