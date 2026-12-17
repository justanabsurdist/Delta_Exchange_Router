# Design system

Execution Router is a tool a trader keeps open next to their charts. They look at it in short glances: did that alert fill, what did it cost, why did it pick that contract. The interface is built so each of those answers takes one look.

It borrows from four products:

- **Zerodha Kite** for restraint. Numbers come first, colour means something, and nothing decorates.
- **Groww** for plain language. One large figure tells you the outcome, and the detail sits quietly under it.
- **Linear** for speed. A sidebar, a command palette, keyboard navigation, and motion that answers what you did.
- **Comptoir** for the frame and the rules. The page is a sheet floating over a canvas, every colour is a token, and the copy reads like a person wrote it.

## Identity

The visual idea is **measured against modelled**. A trading tool that runs models has two kinds of number on screen, and a trader should never confuse them.

- **Petrol** (`--accent`, `#155e86`) is what actually happened: the router's fills and savings, the chosen route, the receipt.
- **Saffron** (`--model`, `#c47a08`) is what a model expects: the forecast cone, the median path, fill-probability regions, the calibration curve.
- **Ink** (`--ink-line`) is the market itself: prices and realised volatility.

Big figures (spot, the Proof saving, KPIs, receipt figures, the direction call) use the condensed width of IBM Plex Sans with tabular digits, so they read like a price board. That is the one loud typographic move; everything else is set quietly.

The mark is the route line from stage 2, a single path that forks, ending in a saffron dot: the order goes where the model points.

## Principles

1. **Say what happened, in words.** A receipt opens with "Filled 200 lots of CS-BTC-46000-47200-181226", not a status code. The working is underneath for anyone who wants it.
2. **One big thing per page.** The receipt on Route, the spot price on Markets, the saving on Proof. Everything around it stays small and quiet.
3. **Colour is information.** Green is a buy, a fill or money saved. Red is a sell, a block or money lost. Amber is a fallback or something to check. The accent marks what you can act on. Nothing is coloured for decoration.
4. **The trader is in charge.** Rules sit beside the action, save as you change them, and are never overridden without the receipt saying so.
5. **Fast to drive.** Every page and most actions are one shortcut away.

## Frame

- The **sidebar** sits on the canvas (`--bg`): product, search, pages, the webhook URL, and connection status at the foot.
- The **sheet** (`--sheet`) floats 8 px in from the window edge with a 14 px radius, a hairline border and a soft shadow. On phones it goes edge to edge and the sidebar becomes a drawer.
- The **top bar** names the page and keeps three live facts in view: BTC spot, free margin and the venue.
- Content is capped at 1,440 px wide.

## Tokens

Every colour, radius, shadow and duration is a CSS variable on `:root`, redefined under `[data-theme="dark"]`. Components never use raw colours. The theme follows the system until you pick one (sidebar button, the palette, or <kbd>T</kbd>), and the choice is stored in `localStorage`.

| Token | Use |
| :-- | :-- |
| `--bg` | The canvas behind the sheet. |
| `--sheet` | The page. |
| `--surface`, `--surface-2`, `--surface-3` | Cards, then hover and inset areas, then tracks and chips. |
| `--border`, `--border-strong` | Hairlines, then input borders. |
| `--text`, `--text-2`, `--muted`, `--faint` | Four steps of text. |
| `--accent` | Primary actions, focus, selection, and anything measured: the router's own series, fills, savings. |
| `--model` | Anything a model predicts: forecast cones and paths, decision regions, calibration. Never used for a button. |
| `--ink-line` | Market prices and realised volatility. |
| `--buy`, `--sell` | Side, fills and blocks, gains and losses. Also `--success` and `--danger`. |
| `--warning`, `--info` | Fallbacks and things to check, then neutral notes. |
| `--chart-1` to `--chart-3` | Fees, slippage and missed fills, in that order. |
| `--chart-4`, `--chart-5` | Implied volatility, and the EWMA and direction model. |

Each tone has a `-soft` variant for badge and callout backgrounds.

## Type

- **IBM Plex Sans** for everything, loaded as a variable font with weight and width axes, at 13.5 px body size. Headings are 600 to 650 weight with slightly negative tracking.
- **Plex Sans at 85% width** for big figures, through `--stretch-display`.
- **IBM Plex Mono** only for things that are codes: contract symbols, order IDs, product IDs, endpoints and log lines.
- Tabular figures only where numbers line up: tables, figures, KPIs, chart axes and inputs. Running text keeps proportional figures.

Sizes run 11, 11.5, 12, 12.5, 13, 13.5, 14.5, 17 and 22 px, with 30 to 56 px for the one hero figure on a page.

## Components

| Component | Notes |
| :-- | :-- |
| Segmented control | The thumb slides under the active option. The buy and sell switch paints its thumb in the side's colour, like an order window. |
| Badge | Sentence case with a dot. Tones: success, danger, warning, info, accent, neutral. |
| Figures strip | Four facts in a row with hairline dividers, never a grid of identical cards. |
| Timeline | The three stages of a receipt, each with a state node: passed, blocked, waiting, fell back or skipped. |
| Candidate list | Every contract the router scored, its score bar, max loss, theta and vega cost, depth, and why it won or lost. |
| Table | Dense, with a sticky header, right-aligned numbers and row hover. Rows open with a click or <kbd>Enter</kbd>. |
| Drawer | Order receipts open from the right, or from the bottom on a phone. |
| Command palette | <kbd>Ctrl</kbd> <kbd>K</kbd>. Pages, actions, rule switches and recent orders, with fuzzy search. |
| Toast | Bottom right. Reuses the verb from the action: "SR-1043 filled". |
| Line chart | Prices, volatility, savings, calibration and payoff. Optional bands, a shaded forecast region after a "Now" divider, reference lines, a pulsing dot on the latest price, and a crosshair readout. The payoff chart fills green above zero and red below. |
| Heatmap | The fill model's decision map. Colour is fill chance; the green outline is the region where the router rests as maker. Hover a cell for the numbers behind it. |
| Histogram, donut, bars, gauge | Cost distributions, structure mix, feature importances and the direction call. |
| Chips | Compact legends and one-number facts beside a chart title. |

## Copy

- Sentence case everywhere. No all-caps labels or badges.
- Plain words: "Account check", not "Pre-Trade Gate". "Take the rest", not "Taker remainder conversion".
- Buttons say exactly what happens: "Send alert", "Place this order", "Reset session".
- Errors say what went wrong and what to do: "Keep at least one instrument on. The router needs somewhere to send the order."
- Empty states invite the next step with a button.
- No arrows appended to button text, and no strings of items joined by middle dots.

The same rules apply to text the backend writes into receipts, in `pre_trade_gate.py`, `structure_selector.py`, `main.py` and `delta_client.py`.

## Motion

Motion answers an action. Nothing animates on its own except the live status dot.

- Pages fade up 4 px on navigation.
- Segmented thumbs slide, switches spring, menus and dialogs pop, the drawer slides in.
- Sending an alert is the one orchestrated moment: the three stages tick through while the backend works, then the receipt rises in, stage by stage.
- Bars on the Proof page tween between values as you drag the timeout, and the savings curve and histograms morph to the new replay.
- Charts draw in once: lines and bands reveal left to right, heatmap cells fade in along the diagonal, the gauge needle settles with a slight overshoot, headline numbers count up. After that they only move when their data does.
- The latest price on the Markets chart pulses, the one ambient animation besides the status dot.
- `prefers-reduced-motion` turns all of it off.

## Keyboard

| Keys | Action |
| :-- | :-- |
| <kbd>Ctrl</kbd> <kbd>K</kbd> or <kbd>/</kbd> | Command palette |
| <kbd>Ctrl</kbd> <kbd>Enter</kbd> | Send the test alert |
| <kbd>G</kbd> then <kbd>R</kbd>, <kbd>O</kbd>, <kbd>M</kbd>, <kbd>L</kbd> or <kbd>P</kbd> | Route, Orders, Markets, Models, Proof |
| <kbd>B</kbd>, <kbd>S</kbd> | Set the test alert to buy or sell |
| <kbd>T</kbd> | Switch theme |
| <kbd>?</kbd> | Show shortcuts |
| <kbd>Esc</kbd> | Close a panel |

On a Mac, <kbd>⌘</kbd> replaces <kbd>Ctrl</kbd>.

## Code

The client is plain HTML, CSS and JavaScript with no build step, so the Docker image needs nothing but Python.

- `frontend/index.html` holds the shell, the static parts of each page and an inline SVG icon sprite.
- `frontend/static/styles.css` holds tokens first, then components in the order they appear on screen.
- `frontend/static/charts.js` is a small SVG chart kit with no dependencies (`Charts.line`, `heatmap`, `histogram`, `donut`, `hbars`, `gauge`, `spark`, `countUp`). Charts read colours from CSS variables, redraw on resize, and respect `prefers-reduced-motion`.
- `frontend/static/app.js` keeps one `state` object. Each page has a render function that writes HTML from it. Events are delegated from `document`, and routing is hash-based (`#/orders/SR-1042` opens that receipt).
- Asset URLs carry a version query (`?v=4.0.2`). Bump it when you change the CSS or JavaScript so browsers fetch the new files.
