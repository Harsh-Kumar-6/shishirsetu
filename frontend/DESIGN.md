# ShishirSetu · design

**Direction: a dispatch board, not a SaaS dashboard.** People use this under pressure
at 3 a.m. in a full ward, so it borrows from railway departure boards, ICU charts and
printed duty rosters: ruled lines, dense tables, numbers you can read at arm's length,
and colour used only when it means something.

## Rules
1. **Colour means state, never decoration.** Green = free bed. Saffron = held for an incoming
   patient. Grey = occupied. Vermillion = P1 / failure. Cobalt = the one thing you can act on.
   Nothing else gets colour: no gradients, no tinted cards.
2. **Rules, not cards.** Panels are separated by 1 px hairlines and labelled section headers.
   No drop shadows, no rounded "card" boxes; corner radius is 2 px at most.
3. **Numbers are mono and tabular.** Bed counts, timers, IDs, scores and times use Plex Mono
   so columns line up and digits don't jump while live data changes.
4. **Labels are condensed capitals.** Section and column labels use Plex Sans Condensed,
   uppercase, letter-spaced, in the muted ink colour.
5. **Show the beds, not a percentage.** Ward capacity is drawn as a strip of one cell per bed
   (filled = occupied, hatched saffron = held, outlined green = free). It's the signature element.
6. **No fake data.** If something isn't measured yet (AQI, road ETA), show "—" with a note, not a number.
7. **Two themes, chosen by job.** "Paper" (light) for desks and doctors in bright wards;
   "Night shift" (dark) by default for the control room. Both are full token sets.

## Tokens
| Token | Paper | Night shift | Use |
|---|---|---|---|
| `paper` | `#F3F0E8` | `#0E1011` | page |
| `sheet` | `#FBFAF6` | `#15191B` | panels, inputs |
| `ink` | `#17140F` | `#ECE7DC` | text, primary buttons |
| `ink-2` | `#4A453C` | `#B4AEA2` | secondary text |
| `ink-3` | `#857E71` | `#7D786E` | labels, muted |
| `rule` | `#D8D2C4` | `#2A2F31` | hairlines |
| `free` | `#1E7A4A` | `#3DBE7A` | free beds, success |
| `held` | `#B86F00` | `#F0A21A` | held beds, waiting |
| `occ` | `#8B8475` | `#5E5A52` | occupied beds |
| `crit` | `#C8361A` | `#FF5A36` | P1, errors, failure |
| `action` | `#1747C4` | `#86A7FF` | links, focus, active tab |

## Type
- **IBM Plex Sans** for UI text (14 px base; dense tables 13 px)
- **IBM Plex Sans Condensed**, 600, uppercase, +0.08em, for labels and headings
- **IBM Plex Mono** for every number, ID and timer
- **Noto Sans Devanagari** for the शिशिर सेतु wordmark only

## Components
- **Bed strip**: one 9×14 px cell per bed, 2 px gap, wraps; legend once per screen.
- **Priority tag**: square, mono, `P1` solid vermillion, `P2` saffron outline, `P3`/`P4` ink outline.
- **State track**: referral states drawn as stations on a line; passed = filled, current = ringed.
- **Countdown**: mono minutes:seconds with a draining 2 px bar; turns vermillion under 30 s.
- **Buttons**: rectangular. Primary = ink fill. Accept = green fill. Decline/release = vermillion outline.
