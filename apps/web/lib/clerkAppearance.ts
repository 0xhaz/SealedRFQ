import type { ClerkProvider } from "@clerk/nextjs";
import type { ComponentProps } from "react";

/*
 * Taken from the provider's own props rather than imported from `@clerk/types`, which is not a
 * dependency here and would be a second version of Clerk's types to keep in step for one name.
 */
type Appearance = NonNullable<ComponentProps<typeof ClerkProvider>["appearance"]>;

/**
 * The ledger theme, handed to Clerk.
 *
 * Clerk's components render their own markup inside ours — the organisation profile on
 * "Members & roles", the account menu, the sign-in card, the choose-organization task. Left
 * alone they arrive in Clerk's default palette: cool greys, a blue accent, a system sans and
 * soft shadows, none of which this interface uses. On a page made of ruled paper and hard
 * offset shadows, that reads as a third-party widget bolted on rather than part of the product.
 *
 * **These are literal values rather than `var(--ink)` on purpose.** Clerk derives shades from
 * what it is given — `colorNeutral` generates borders and hover states, `colorPrimary` its own
 * hover and active tints — and that derivation happens in JavaScript, which cannot resolve a CSS
 * custom property. A `var()` here produces an unparseable colour and the derived shades fall back
 * to Clerk's defaults, so the component ends up half-themed in a way that looks like a styling
 * bug rather than a configuration one.
 *
 * The cost of literals is that they can drift from `:root` in `app/styles/ledger.css`.
 * `test/clerkAppearance.test.ts` reads both and fails when they disagree.
 */

/** Taken from `:root` in `app/styles/ledger.css`; the test keeps them in step. */
const PAPER = "#f6f3ec";
const CARD = "#fffdf7";
const INK = "#17130d";
const MUTED = "#776e5e";
const LINE = "#ddd5c5";
const RED = "#d22c2c";
const GREEN_INK = "#0b6847";
const AMBER_INK = "#8a5f0b";

const SANS = 'var(--font-sans), "Space Grotesk", system-ui, sans-serif';
const MONO = 'var(--font-mono), "IBM Plex Mono", ui-monospace, monospace';

export const clerkAppearance: Appearance = {
  variables: {
    // A Clerk card sits among our panels, so it takes the panel's paper rather than white.
    colorBackground: CARD,
    colorForeground: INK,
    colorMutedForeground: MUTED,
    colorBorder: LINE,

    /*
     * Ink, not grey. Clerk generates its borders and hover states from this, and a neutral grey
     * against warm paper reads as a slightly dirty smudge — the one place a wrong value is
     * visible everywhere at once rather than in a single control.
     */
    colorNeutral: INK,

    /*
     * The primary action in this interface is ink-filled with a red offset shadow, and red is
     * reserved for accents, links and danger. So primary is ink: taking red here would make every
     * Clerk button look like a destructive one.
     */
    colorPrimary: INK,
    colorPrimaryForeground: PAPER,

    colorDanger: RED,
    // The ink variants, because these colour text. The bright accents stay for dots and rules,
    // where nothing has to be read off them — the reasoning is in `:root` beside them.
    colorSuccess: GREEN_INK,
    colorWarning: AMBER_INK,

    colorInput: "#ffffff",
    colorInputForeground: INK,

    // Focus rings here are red, matching `:focus-visible` across the rest of the interface.
    colorRing: RED,
    colorShadow: INK,
    /*
     * Explicit rgba. Core 3 renders `colorModalBackdrop` at full opacity, where Core 2 applied 15%
     * for you — a flat ink sheet would hide the page behind the modal completely.
     */
    colorModalBackdrop: "rgba(23, 19, 13, 0.35)",

    // 4px, as `.panel` and `.btn-primary` use. Clerk's own default is 0.375rem.
    borderRadius: "4px",

    fontFamily: SANS,
    // Buttons are mono here, which is what makes them read as stamped rather than drawn.
    fontFamilyButtons: MONO,
    fontFamilyMono: MONO,
    // Matches `.note`, the size most prose in a panel is set at.
    fontSize: "13px",
  },
  options: {
    // Nothing social is configured, but if it ever is, block buttons match the full-width
    // controls this interface uses rather than a row of icons.
    socialButtonsVariant: "blockButton",
  },
};
