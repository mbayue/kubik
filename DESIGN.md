# Kubik Design Direction

## Identity & Voice

- **Product:** Kubik (`kubik.my.id`), a real-time Sandbox Router, Side-by-Side Race Playground, and Mission Control console for developers and coding agents.
- **The sandbox desert:** the product name means cube and the product runs sandboxes, so its picture is a desert of cube buildings. The light theme prints it as halftone dots in cobalt and sand. The dark theme shows the same place at night, flooded and backlit by a moon, in fine ASCII glyphs. The interface around it stays quiet: white or near-black ground, one accent, large medium-weight type.
- **Copywriting:** Concrete, operator-facing language describing real behavior. Never use AI marketing buzzwords, fabricated statistics or testimonials, decorative emojis, or em dashes in UI copy or `<title>`. Use sentence case everywhere. No numbered or uppercase kickers above headings.

## Color

Tokens live in `src/index.css`. `src/lib/theme.ts`, `public/theme-init.js` and the `index.html` boot shell pin the header colors and must match (checked by `src/lib/repoGuardrails.test.ts`).

| Token             | Light (default) | Dark      | Use                                         |
| ----------------- | --------------- | --------- | ------------------------------------------- |
| `--signal`        | `#1b35d1`       | `#b9d0ff` | The one accent: selected, primary, live     |
| `--signal-ink`    | `#ffffff`       | `#0a1020` | Text on the accent                          |
| `--core-paper`    | `#ffffff`       | `#06080d` | Page ground, inset fills                    |
| `--core-surface`  | `#f3f4fa`       | `#0e1219` | Boards (`.core-panel`, `.core-dock`)        |
| `--core-fg`       | `#0e1230`       | `#e8edf6` | Text                                        |
| `--core-mute`     | `#545a78`       | `#98a3b8` | Secondary text                              |
| `--core-selected` | `#e2e7ff`       | `#1a2740` | Selected row                                |
| `--terminal-bg`   | `#0a0e2a`       | `#020306` | Command prompts, output, code               |
| `--scene-ground`  | `#1b35d1`       | `#06080d` | Header, bands, footer, sky of every picture |
| `--scene-light`   | `#fbecc4`       | `#f2f7ff` | Lit sand, or the moon                       |

- **Sand is for pictures and for the command line.** On light surfaces it appears only inside a scene or as the Run button in a prompt. The dark theme has no sand color: it is moonlight blue on near-black.
- **Status uses text color plus a word** (`--status-ok`, `--status-warn`, `--status-err`), never color alone.
- **Zero-flash theme switching:** the synchronous `<head>` script (`/theme-init.js`) sets `.dark` and `data-theme` on `<html>` before first paint; toggling adds `.theme-switching` briefly to prevent color-transition flashes.

## Typography

- **Display & UI:** `Host Grotesk Variable` (self-hosted from `@fontsource-variable/host-grotesk`). Headlines are large, weight `500` and tightly tracked; do not make them bold. Numbers use `tabular-nums`.
- **Monospace:** `Geist Mono Variable` for what a person would type or a machine would print: commands, terminal output, code, `sandboxRef` ids, paths, key prefixes and tile codes. It also draws the ASCII scenes. Labels, metadata, timings and costs use the UI face.
- Separate inline metadata with commas or spacing. Do not use a middot.

## Pictures

- **`DitherScene.tsx`** draws a scene in WebGL 2 from two small grayscale files, `src/assets/scene-*.webp` by day and `scene-*-night.webp` by night. Each file is packed: the top two thirds hold brightness, the bottom third holds a sky mask (left) and, on the right, depth by day or a water mask by night. The shader is in `src/lib/ditherShader.ts`.
- **Night pictures** keep a soft copy of the picture under the glyphs, so stone and water stay readable in shadow. Never draw them as bright glyphs on a flat ground.
- **Scenes:** `dunes` (landing hero, Routing), `horizon` (footer, Mission Control, Docs), `relay` with one toppled building between two standing ones (Failover, Race), and `buried` (not found page).
- **Behavior:** a scene assembles from the left when first shown. By day clouds drift and glyphs show through around the pointer; by night clouds pass the moon, the water moves, and the pointer lifts the light. While a Run is active, light waves cross the ground. Nothing else floats over a picture.
- **Cost:** drawing is capped at 30 frames per second and stops when the scene is off screen or the tab is hidden. `calm` scenes on workspaces stop after they assemble. Without WebGL 2 the flat `--scene-ground` color stays.
- **Text over a picture** needs clear sky: `quiet` empties the left side, `is-dimmed` fades a band toward its title and totals, and `is-faded` blends the top edge into the header color. Never set text on lit sand.
- **Dots as a motif:** boot time is always a dot pattern and command time is solid (`.time-boot`, `.time-exec`). Link underlines, Failover links and fleet bars use the same dots.

## Layout & Components

- **Shared chrome:** `TopNav` (skip link, wordmark, page links, `Keys` drawer trigger, theme toggle) and `AppFooter` (link columns in the sky above the `horizon` scene). Below `768px` the page links and Provider keys move into a menu in the header. Do not fix a bar to the bottom of the screen.
- **Landing hero and dock:** the command runner and the fleet sit in `.core-dock`, which overlaps the foot of the picture so the prompt is in the first view.
- **Fleet board (`FleetBoard.tsx`):** one cell per Provider. The filled cell slides to wherever the next Run goes; picking a cell pins that Provider.
- **Provider tile (`LineTile.tsx`):** a two-letter code from `src/lib/providerCodes.ts`, always beside the Provider name. Outlined (`muted`) means unavailable.
- **Workspaces:** `PageBand` holds the title, one-sentence description and live totals, then controls, then data.
- **Boards, not bordered cards:** `.core-panel` is a borderless tinted board. Separate content inside it with space, a hairline, or an inset `--core-paper` fill. Never nest a panel in a panel.
- Mission Control (`/console`) segmented view & ownership: `.core-segment` toggle switches the feed and inspector cleanly between ephemeral `Runs` and stateful `Sessions` (with `Start 2-minute demo session`, live TTL countdown, attached commands, and file/archive transfer guidance). Public demos render a `Read-only` badge when viewed by other users, while owner-scoped runs/sessions keep unlocked kill controls; ownership and other routine metadata render as muted inline text rather than badges.
- Routing label helper (`src/lib/routingLabels.ts`): use `formatPolicyLabel` whenever displaying a Routing Policy strategy or stored `policyUsed` (`fastest` -> `Fastest`, `cheapest` -> `Cheapest`, `failover_chain` -> `Failover chain`, `race` -> `Race`, `pinned:<id>` -> `Pinned to <Provider name>`) and `formatBootStallFallback` for boot-stall failover timings so every view uses one name per concept. Show Provider names with `formatProviderName` (or `formatRunProviderLabel`, which shows `Auto` before routing picks one), never raw ids; show failure classes and Provider statuses with `formatFailureClassLabel` and `formatProviderStatusLabel` from `src/lib/runDisplay.ts`.
- Sandbox Size controls: a `Select` (`6px` radius, `min-h-11` on mobile) in the run bars, Race Playground and demo Session launch. In the run bars (landing page, `QuickRunBar`, Mission Control), `xlarge` shows a `needs BYOK` hint and stays disabled until BYOK keys are set. Race Playground and demo Session launch always use shared keys, so their selects stop at `large` and don't list `xlarge`. An expanded Provider fleet row shows its named supported size range (for example `small to large`, with exact vCPU/GB below it and no en dash).
- **Command prompts (`.core-prompt`):** shared between the landing dock, `QuickRunBar` and `RacePlayground`.
- **Buttons:** `.core-cta` for the primary action, `.core-btn-secondary` for others (`data-size="sm"` for toolbars, `data-tone="attention"` for a failed or failover Run, `data-tone="danger"` for destructive actions, filled on hover and on an armed confirm with `data-state="armed"`), `.core-chip-btn` for presets and filters, `.core-segment` for one-of-a-few choices.
- **CSS precedence:** the `core-` classes are unlayered, so a Tailwind utility cannot override a property they set. Use their `data-` variants or change the class.
- **Base UI (`shadcn` `base-nova`):** use `render` props (never `asChild`) and explicit `items` on `Select`. Primary and secondary buttons are pills. Other controls use `6px` to `8px`, boards `14px`, and pictures `20px`.
- **Exception-only badges:** `<Badge>` is reserved for exceptions and attention states (`Read-only`, `Public` preview access, `New key`, `Failover`, Race winner `Fastest` / `Cheapest`). Routine metadata is plain muted text.
- **States:** every Convex-backed view has explicit loading, empty and error states. Each loading panel renders one height-reserved `<Skeleton>` block with `aria-busy="true"` and an `aria-label="... loading"` on the region, so layout does not shift.
- **Honest data:** zero fabricated metrics and zero pulsing dots.
- **One dialog:** the `ByokDrawer` slide-over is the only modal. Selectable rows are clickable across their full width.

## Motion & Accessibility

- **Motion library:** `motion` drives layout animation such as the sliding fleet cell. Its features load as a separate chunk (`src/lib/motionFeatures.ts`), so use the `m` components, never `motion.*`. Content must never depend on that chunk to become visible; scroll reveals use the CSS-based `Reveal.tsx`.
- Use explicit property transitions, never `transition-all`. Under `prefers-reduced-motion: reduce`, scenes draw one still frame, reveals are skipped and `MotionConfig` turns layout animation off.
- **Contrast:** every text pairing passes WCAG AA (`>= 4.5:1` body, `>= 3:1` UI and large text) in both themes.
- **Keyboard & touch:** visible `:focus-visible` outlines, logical Tab order, `Escape` dismisses the drawer, no horizontal overflow at `390px`, `>= 44px` tap targets below `640px`. Scenes are `aria-hidden`.
