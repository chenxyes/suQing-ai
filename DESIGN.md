# Design · 溪语 AI Grid World（网格构成样张）

The web console's visual system. Product truth lives in `PRODUCT.md`; this file records the visual decisions as built. Implementation: `public/app/grid.css` (tokens, components, legacy re-skin layer), `public/app/grid-world.js` (grid numerals, language proxy), self-hosted fonts in `public/app/fonts/`.

Approved references: `.impeccable/mocks/comp-b.webp` (chosen composition, with the user's edits: no top brand bar, no 开源版 badge, compressed specimen band). `comp-a.webp` is the unchosen alternative. Both carry their generation prompt (`.json` sidecar).

## World

A Wim Crouwel gridded type specimen. White paper with a visible 24px construction grid, ink plus one accent color, 1px-outlined rectangles, and zero radius. A single blue diagonal is the only element that breaks the grid. Her numbers are built cell by cell on the grid.

Refused: pink sakura gradients, glassmorphism and blur, soft shadows, rounded cards, emoji as icons, floating petals.

## Tokens (sampled from comp pixels)

| Token | Light | Dark | Role |
|---|---|---|---|
| `--gw-paper` | `#FBFBFC` | `#0B0E14` | page ground |
| `--gw-paper-2` | `#FFFFFF` | `#0F131B` | component fill |
| `--gw-grid` | `#E4EAF3` | `#161C28` | construction grid lines |
| `--gw-dot` | `#CAD4E6` | `#263049` | dot-matrix texture inside the band |
| `--gw-ink` | `#121212` | `#ECEFF5` | text, component outlines |
| `--gw-ink-2` / `--gw-mute` | `#3A3A3F` / `#5E6270` | `#C3C8D3` / `#9AA1B2` | secondary / caption text |
| `--gw-blue` | `#0555FC` | `#4F86FF` | the only accent: active state, labels, primary action, diagonal |
| `--gw-blue-wash` | `#EAF0FF` | `#14213F` | hover rows, info strips |
| `--gw-rule-soft` | `#C9D0DC` | `#2B3345` | secondary dividers |

Color strategy: restrained. Blue appears only where something is active, primary, or labelled. Never use it as decoration.

## Type

- Display Chinese: Noto Sans SC 900, self-hosted as unicode-range slices (`XY Display SC`). Used for her name, module titles, and the wordmark.
- Numerals / Latin: Chakra Petch 500/600 (`XY Grid`). Its octagonal cuts echo the grid glyphs.
- Body text: system PingFang SC stack.
- Labels are 12–15px, bold, letter-spaced 0.06–0.14em, in blue. There are no eyebrows above headings.

## Components

- **Specimen band** (`.gw-band`): full width, 1px blue frame, dot texture, three cells (name / affection / now). On desktop it is 204px tall; on mobile it stacks into cells. A blue diagonal (`.gw-band-slash`) runs bottom-left to top-right behind the text.
- **Grid numerals** (`.gw-num`, rendered by `grid-world.js` from `#aff-val`): 5×7 cells per digit. When the value changes, the cells rebuild top-left to bottom-right. This rebuild is the one authored motion; it is disabled under reduced motion.
- **Stage row** (`.gw-stage`): five boxed cells. Past stages are ink, the current stage is blue, future stages are outlined.
- **Buttons** (`.gw-btn`): primary is a solid blue rectangle with a white diagonal slash at its end. Secondary is an outlined rectangle with a blue slash.
- **Tabs**: one boxed column (desktop rail) or row (mobile). The active tab is solid blue with a diagonal.
- **Modules**: a 1px ink outline, blue display title, and description. Link modules end in a footer strip, "进入 | +".
- **Toggles**: square, 64×28, with 开 / 关 printed inside; on is solid blue.
- **Spec rows** (accordion settings): blue title column, value column, and a diagonal-arrow cell that rotates when the row expands.
- **Focus**: a 2px blue outline with 2px offset. Selection is blue with white text. Scrollbars are square and thin.

## Layout

- Desktop (≥860px): the band spans the top. Below it, a 264px left column holds the nav, actions, her daily note, and account; the workspace scrolls independently on the right.
- Mobile: band, then tabs (horizontal scroll), then the two actions, then the workspace, then the note and account.

## Migration notes

`grid.css` §5 is a re-skin layer over the legacy `glass.css` / `dashboard.css` classes, using `body.gw` scope and `!important`, because the legacy sheets rely on `!important` themselves. Delete each override once the component behind it is rewritten natively.

To adopt the world on another page: add `class="gw"` to `<body>`, then load `fonts/fonts.css` and `grid.css` after the existing sheets.
