# Accessibility

**Target:** [WCAG 2.2](https://www.w3.org/TR/WCAG22/) Level AA, in the light and dark themes, from 320 CSS px wide to large desktop screens.

**Status (2026-11-24):** partially conformant. A review against WCAG 2.2 AA found no remaining failures in automated testing (axe-core in five browser profiles, both themes), keyboard testing or code review. Screen-reader testing with VoiceOver and NVDA has **not** been done yet, so we don't claim full conformance. See [Known gaps](#known-gaps).

Report an accessibility problem by opening an issue in this repository.

## How it's tested

| Check | Where | What it covers |
| --- | --- | --- |
| axe-core, WCAG 2.0/2.1/2.2 A and AA rules | `e2e/a11y.spec.js` | Every public and signed-in page in light and dark (including the admin usage metrics page, as an MFA admin), a modal dialog and the open phone menu, in Chromium, Firefox, WebKit and phone Chrome and Safari |
| Keyboard | `e2e/a11y.spec.js` | Skip link, a visible focus ring, spinning the wheel and choosing and flipping a coin from the keyboard |
| Session timeout warning | `e2e/session-timeout.spec.js`, `__tests__/components/sessionTimeoutWarning.test.js`, `__tests__/api/auth/session.test.js` | The warning opens two minutes before the end, "Stay signed in" (or Escape) extends the session, checking the time left isn't activity, re-authenticating at the 12-hour limit starts a new window, and the signed-out notice returns to the same page |
| Reflow | `e2e/responsive.spec.js` | No sideways scrolling at 320, 768, 1024 and 1440px wide |
| Component checks (jest-axe) | `__tests__/components/a11y.test.js`, `__tests__/components/usageMetricsPage.test.js` | Dialogs, the open navigation menu, the Appearance page and the usage metrics tables; focus trap, Escape and focus return in the coin editor |
| Colour contrast of theme tokens | `__tests__/ui/theme-tokens.test.js` | Every text token at 4.5:1 or more on the page in both themes; white on filled accent surfaces at 4.5:1 or more |
| Page titles | `__tests__/ui/page-titles.test.js` | Every route sets its own title |
| Lint | `eslint-plugin-jsx-a11y` (recommended set) in `eslint.config.mjs` | Labels, keyboard handlers, ARIA use |

axe finds roughly a third of WCAG issues, so the manual review below is what gives confidence in the rest.

## WCAG 2.2 AA review

Status: **Pass** = meets the criterion; **Gap** = doesn't yet, see Known gaps; **N/A** = the app has no content of that kind.

### Perceivable

| Criterion | Status | Notes |
| --- | --- | --- |
| 1.1.1 Non-text content | Pass | Icons next to text are `aria-hidden`; icon-only buttons have names (for example "Delete wheel Lunch"). The wheel and host canvases are hidden from assistive tech, and the page lists every category and its odds as text and announces the result. |
| 1.2.x Time-based media | N/A | No audio or video. |
| 1.3.1 Info and relationships | Pass | Form fields have `<label>`s; groups use `fieldset`/`legend` or `role="group"`; breadcrumbs are a labelled `nav` that marks the current page with `aria-current`. |
| 1.3.2 Meaningful sequence | Pass | DOM order matches visual order. |
| 1.3.3 Sensory characteristics | Pass | Instructions don't depend on shape, position or colour. |
| 1.3.4 Orientation | Pass | Works in portrait and landscape; the wheel is capped by screen height. |
| 1.3.5 Identify input purpose | Pass | `autocomplete` on name, email, username, password and one-time-code fields. |
| 1.4.1 Use of colour | Pass | Footer links are underlined; password rules show ✓/✗ as well as colour; the selected coin has a check mark and `aria-pressed`. |
| 1.4.3 Contrast (minimum) | Pass | Text tokens checked in both themes; dark-mode primary buttons moved to `--accent-solid` (was 3.7:1, now 5.2:1); feature badges blend toward the text colour. |
| 1.4.4 Resize text | Pass | `rem` and `clamp()` sizing; zoom is never limited in `viewport`. |
| 1.4.5 Images of text | Pass | None, apart from user-uploaded coin faces. |
| 1.4.10 Reflow | Pass | `e2e/responsive.spec.js`; the capacity grid scrolls inside its own labelled region. |
| 1.4.11 Non-text contrast | Pass | Focus ring, form borders and toggles are 3:1 or better against their background. |
| 1.4.12 Text spacing | Pass | No fixed heights on text containers. |
| 1.4.13 Content on hover or focus | Pass | No hover-only tooltips; native `title` tooltips only repeat visible names. |

### Operable

| Criterion | Status | Notes |
| --- | --- | --- |
| 2.1.1 Keyboard | Pass | The coin picker, mock sign-in accounts and wheel share search were mouse-only and now work from the keyboard (buttons, labelled radios, an ARIA combobox). |
| 2.1.2 No keyboard trap | Pass | Dialogs trap Tab on purpose and release on Escape or close (`components/useDialog.js`). |
| 2.1.4 Character key shortcuts | N/A | None. |
| 2.2.1 Timing adjustable | Pass | Two minutes before a session ends, an alert dialog (`components/SessionTimeoutWarning.js`) counts down, well over the 20 seconds required. At the 30-minute idle limit (`SESSION_IDLE_MINUTES`), "Stay signed in" extends the session in one action. At the 12-hour limit from sign-in (`SESSION_MAX_HOURS`), "Confirm it's you" re-authenticates, which starts a new 12-hour window. Activity in other tabs is taken into account. See [Session limits](#session-limits). |
| 2.2.2 Pause, stop, hide | Pass | Spins and flips run only when asked and stop by themselves. |
| 2.3.1 Three flashes | Pass | No flashing content. |
| 2.3.3 Animation from interactions (AAA, applied) | Pass | Reduced motion skips spin and flip animations and hover movement. |
| 2.4.1 Bypass blocks | Pass | "Skip to main content" link. |
| 2.4.2 Page titled | Pass | Every route: "Page · Wheely Useful Utils!". |
| 2.4.3 Focus order | Pass | Dialogs move focus in and return it to the trigger; `autoFocus` only moves focus into something the user just opened. |
| 2.4.4 Link purpose | Pass | Link text describes the destination. |
| 2.4.5 Multiple ways | Pass | Navigation, dashboard and breadcrumbs. |
| 2.4.6 Headings and labels | Pass | |
| 2.4.7 Focus visible | Pass | Global `:focus-visible` ring, 2px, `--focus-ring`. |
| 2.4.11 Focus not obscured (minimum) | Pass | `scroll-padding-top` keeps focused elements clear of the sticky header. |
| 2.5.1 Pointer gestures | Pass | No multi-point or path gestures. |
| 2.5.2 Pointer cancellation | Pass | Actions fire on click (release), not press. |
| 2.5.3 Label in name | Pass | Accessible names start with the visible text. |
| 2.5.4 Motion actuation | N/A | |
| 2.5.7 Dragging movements | Pass | No drag-only actions. |
| 2.5.8 Target size (minimum) | Pass | 24×24px or more (axe `target-size`); phone menu rows are 44px. |

### Understandable

| Criterion | Status | Notes |
| --- | --- | --- |
| 3.1.1 Language of page | Pass | `<html lang="en">`. |
| 3.2.1 / 3.2.2 On focus / on input | Pass | Focus and input never change context; the theme setting only changes colours. |
| 3.2.3 / 3.2.4 Consistent navigation and identification | Pass | Shared header, footer and breadcrumbs. |
| 3.2.6 Consistent help | Pass | About and Privacy links are in the same place on every page. |
| 3.3.1 Error identification | Pass | Errors are text, announced with `role="alert"`. |
| 3.3.2 Labels or instructions | Pass | Password rules are shown while typing. |
| 3.3.3 Error suggestion | Pass | Messages say how to fix the problem. |
| 3.3.4 Error prevention (legal, financial, data) | Pass | Account and user deletion ask for confirmation and recent re-authentication. |
| 3.3.7 Redundant entry | Pass | No flow asks for the same information twice. |
| 3.3.8 Accessible authentication (minimum) | Pass | Password managers and paste work; passkeys and social sign-in are offered; codes allow `one-time-code` autofill. |

### Robust

| Criterion | Status | Notes |
| --- | --- | --- |
| 4.1.2 Name, role, value | Pass | Menu button has `aria-expanded`/`aria-controls`; dialogs have `role="dialog"`, `aria-modal` and a name; toggles use `aria-pressed`; comboboxes use `aria-activedescendant`. |
| 4.1.3 Status messages | Pass | The wheel result, coin result, saved settings and form errors are live regions. |

## Known gaps

- **Screen readers:** not yet tested by hand with VoiceOver (macOS and iOS) or NVDA (Windows). Do this before claiming conformance.
- **Coin flip in Safari:** WebKit shows the back of the tails face when a coin lands on heads (a visual bug). The announced and recorded result is correct.
- **Third-party sign-in:** Google, Microsoft and GitHub sign-in pages are outside this app.
- **User content:** wheel slice and coin colours are chosen by users; the wheel's white labels have a dark shadow to stay readable on most colours, but a very light slice colour can still make them hard to read.

## Session limits

Sessions have two limits, and both can be extended from the warning:

- **Idle (30 minutes):** any request slides it; "Stay signed in" (`POST /api/auth/session`) slides it on purpose. Checking the time left (`GET /api/auth/session`) doesn't.
- **Absolute (12 hours):** activity can't move it, because it bounds how long a stolen session cookie works. Re-authenticating (password and second factor, or signing in with the provider again) starts a new 12-hour window, so the limit still means "12 hours since someone last proved who they are".

## Rules for new code

See "Accessibility" in `AGENTS.md`.
