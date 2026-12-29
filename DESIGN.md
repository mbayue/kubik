# Kubik Design Direction

## Identity & Voice

- **Product:** Kubik (`kubik.my.id`), a real-time Sandbox Router, Side-by-Side Race Playground, and Mission Control console for developers and coding agents.
- **The harbor:** every sandbox is a berth and every command is a boat, so the picture is a seaside town of cube houses printed as fine dots. The page is one paper and one ink, and both change with the hour: day, dusk or night. The interface around the picture stays quiet: ruled lines, large serif headings, no cards inside cards.
- **Copywriting:** Concrete, operator-facing language describing real behavior. Never use AI marketing buzzwords, fabricated statistics or testimonials, decorative emojis, or em dashes in UI copy or `<title>`. Use sentence case everywhere. No numbered or uppercase kickers above headings.

## Color

Tokens live in `src/index.css`. `src/lib/theme.ts`, `public/theme-init.js` and the `index.html` boot shell pin the paper colors and must match (checked by `src/lib/repoGuardrails.test.ts`).

| Token           | Day       | Dusk      | Night     | Use                                                 |
| --------------- | --------- | --------- | --------- | --------------------------------------------------- |
| `--core-paper`  | `#fcf4e2` | `#ffdcc0` | `#0b1540` | Every ground, including boards and the header       |
| `--core-fg`     | `#1c3aa9` | `#43258f` | `#f9e9c0` | The one ink: text, lines, primary buttons, pictures |
| `--core-mute`   | `#3f56ad` | `#5f4196` | `#cfc4a8` | Secondary text                                      |
| `--tint`        | `#dfe5f2` | `#f3cdbd` | `#232b4d` | Selected rows, hover, skeletons                     |
| `--flag`        | `#e2402b` | `#e2402b` | `#ff7a5c` | Signal flags, the next Provider, focus rings        |
| `--sea`         | `#1c3aa9` | `#43258f` | `#1a2a6c` | Ground of a Race (`.core-sea`)                      |
| `--terminal-bg` | `#1c3aa9` | `#43258f` | `#060c2b` | Output and code                                     |

- **One ink per hour.** Red is for flags, the Provider that gets the next Run, and focus on paper. Use pale ink for focus on the Race sea and white inside terminals.
- **The landing page travels** from the chosen hour into dusk and then night. `hour-dusk` and `dark` also work on a single section, and in the night theme every section stays night.
- **Status uses text color plus a word** (`--status-ok`, `--status-warn`, `--status-err`), never color alone.
- **Zero-flash theme switching:** the synchronous `<head>` script (`/theme-init.js`) sets `.dark` and `data-theme` on `<html>` before first paint. The stored hour wins. Without one, use the system color scheme and follow changes until an hour is selected. Sync the theme-color meta tag with the chosen hour. Paper and ink are registered properties, so a change of hour fades.

## Typography

- **Display:** `Hedvig Letters Serif` (self-hosted, one weight) for page titles, board titles, Provider names in large lists and headline numbers. Never bold it.
- **UI:** `Instrument Sans Variable` for everything else. Numbers in columns use `tabular-nums`.
- **Monospace:** `Geist Mono Variable` only for what a person would type or a machine would print: commands, terminal output, code, `sandboxRef` ids, paths and key prefixes. Labels, metadata, timings and costs use the UI face.
- Separate inline metadata with commas or spacing. Do not use a middot.

## Pictures

- **`HarborScene.tsx`** draws a scene in WebGL 2 from grayscale files, `src/assets/harbor-*.webp`, and `blue-noise.png`. The shader is in `src/lib/harborShader.ts`; crops, waterlines, moon, sun and boat positions are in `src/lib/harborScenes.ts`.
- **Always dots.** Shapes come from tone, never from drawn outlines, and must be recognizable at a glance on a phone. Phones get their own tall pictures.
- **Scenes:** `bay` (landing hero), `strip` (workspace bands), `lighthouse` (Failover) and `anchorage` (footer).
- **One focal point per scene.** Only `lighthouse` has turning beams. No labels, badges or cards float on a picture; the command box is the one exception.
- **Behavior:** scenes settle after their intro. While a Run is active, the hero water continues moving and the boat sails to the quay. It returns when the Run ends. `--hour` on the nearest ancestor sets day, dusk or night. Text marked `data-scene-text` keeps beams and haze away from it.
- **Cost:** drawing is capped at 30 frames per second and stops when the scene is off screen or the tab is hidden. Idle scenes redraw for resizing and hour changes. Without WebGL 2 the flat paper color stays.
- **Dots as a motif:** boot time is always dotted and command time is solid (`.time-boot`, `.time-exec`, the wake of a racing boat).

## Layout & Components

- **Shared chrome:** `TopNav` (skip link, wordmark, page links, `Keys` drawer trigger, Day/Dusk/Night) and `AppFooter` (link columns in the sky above the `anchorage` scene, always night). Below `768px` the page links and Provider keys move into a menu in the header. Below `940px` one button cycles the hours. Do not fix a bar to the bottom of the screen.
- **Landing hero and dock:** the command runner sits in `.core-dock` on the water, so the prompt is in the first view. Phones stack the picture above the text.
- **Fleet timetable (`FleetBoard.tsx`):** one ruled row per Provider in the order the Routing Policy tries them; rows slide when the order changes. The next Provider is red and says `Next`. Picking a row pins that Provider.
- **Race (`RaceTracks.tsx`):** every boat sails the same distance, so the fastest is always furthest right. Positions come from `src/lib/raceLanes.ts`.
- **Provider flag (`ProviderFlag.tsx`):** a signal flag from `src/lib/providerFlags.ts`, always beside the Provider name. Faded (`muted`) means unavailable.
- **Workspaces:** `PageBand` sets the title into the lower edge of a strip of the bay, then one sentence and live totals, then controls, then data.
- **Boards:** `.core-panel` is paper with a one-pixel ink border. Separate content inside it with space, a hairline or `--tint`. Never nest a panel in a panel.
- Mission Control (`/console`) segmented view & ownership: `.core-segment` toggle switches the feed and inspector cleanly between ephemeral `Runs` and stateful `Sessions` (with `Start 2-minute demo session`, live TTL countdown, attached commands, and file/archive transfer guidance). Public demos render a `Read-only` badge when viewed by other users, while owner-scoped runs/sessions keep unlocked kill controls; ownership and other routine metadata render as muted inline text rather than badges.
- Routing label helper (`src/lib/routingLabels.ts`): use `formatPolicyLabel` whenever displaying a Routing Policy strategy or stored `policyUsed` (`fastest` -> `Fastest`, `cheapest` -> `Cheapest`, `failover_chain` -> `Failover chain`, `race` -> `Race`, `pinned:<id>` -> `Pinned to <Provider name>`) and `formatBootStallFallback` for boot-stall failover timings so every view uses one name per concept. Show Provider names with `formatProviderName` (or `formatRunProviderLabel`, which shows `Auto` before routing picks one), never raw ids; show failure classes and Provider statuses with `formatFailureClassLabel` and `formatProviderStatusLabel` from `src/lib/runDisplay.ts`.
- Sandbox Size controls: a `Select` (`min-h-11` on mobile) in the run bars, Race Playground and demo Session launch. In the run bars (landing page, `QuickRunBar`, Mission Control), `xlarge` shows a `needs BYOK` hint and stays disabled until BYOK keys are set. Race Playground and demo Session launch always use shared keys, so their selects stop at `large` and don't list `xlarge`. An expanded Provider fleet row shows its named supported size range (for example `small to large`, with exact vCPU/GB below it and no en dash).
- **Command prompts (`.core-prompt`):** shared between the landing dock, `QuickRunBar` and `RacePlayground`.
- **Buttons:** `.core-cta` for the primary action, `.core-btn-secondary` for others (`data-size="sm"` for toolbars, `data-tone="attention"` for a failed or failover Run, `data-tone="danger"` for destructive actions, filled on hover and on an armed confirm with `data-state="armed"`), `.core-chip-btn` for presets and filters, `.core-segment` (underlined words) for one-of-a-few choices.
- **CSS precedence:** the `core-` classes are unlayered, so a Tailwind utility cannot override a property they set. Use their `data-` variants or change the class.
- **Base UI (`shadcn` `base-nova`):** use `render` props (never `asChild`) and explicit `items` on `Select`. Corners are `3px` to `4px` everywhere, and pictures run edge to edge with square corners.
- **Exception-only badges:** `<Badge>` is reserved for exceptions and attention states (`Read-only`, `Public` preview access, `New key`, `Failover`, Race winner `Fastest` / `Cheapest`). Routine metadata is plain muted text.
- **States:** every Convex-backed view has explicit loading, empty and error states. Each loading panel renders one height-reserved `<Skeleton>` block with `aria-busy="true"` and an `aria-label="... loading"` on the region, so layout does not shift.
- **Honest data:** zero fabricated metrics and zero pulsing dots.
- **One dialog:** the `ByokDrawer` slide-over is the only modal. Selectable rows are clickable across their full width.

## Motion & Accessibility

- **Tabs:** when a switcher changes a content panel, use labelled tabs and panels with a roving tab stop. Left, Right, Home and End focus and activate tabs. Wrap tab rows where needed and keep the active terminal tab filled with terminal ink on hover.

- **Motion library:** `motion` drives layout animation such as the reordering timetable. Its features load as a separate chunk (`src/lib/motionFeatures.ts`), so use the `m` components, never `motion.*`. Content must never depend on that chunk to become visible; scroll reveals use the CSS-based `Reveal.tsx`.
- Use explicit property transitions, never `transition-all`. Under `prefers-reduced-motion: reduce`, scenes draw one still frame, reveals are skipped and `MotionConfig` turns layout animation off.
- **Contrast:** every text pairing passes WCAG AA (`>= 4.5:1` body, `>= 3:1` UI and large text) at every hour.
- **Keyboard & touch:** visible `:focus-visible` outlines, logical Tab order, `Escape` dismisses the drawer, no horizontal overflow at `390px`, `>= 44px` tap targets below `640px`. Scenes are `aria-hidden`. A phone that shows the desktop page (tall and at least `768px` wide) gets its content set 25% larger.
