import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clerkAppearance } from "@/lib/clerkAppearance";
import { describe, expect, it } from "vitest";

/**
 * Clerk's components are themed with literal colours, and this is what stops them drifting.
 *
 * They have to be literals: Clerk derives shades in JavaScript — borders and hover states from
 * `colorNeutral`, tints from `colorPrimary` — and that derivation cannot resolve a CSS custom
 * property. Passing `var(--ink)` yields an unparseable colour, the derived shades quietly fall
 * back to Clerk's defaults, and the component ends up half-themed in a way that looks like a
 * styling bug rather than a configuration one.
 *
 * The price of literals is two sources of truth. So this reads `:root` out of the stylesheet and
 * fails if the two disagree — changing `--ink` without changing the Clerk config is the mistake
 * worth catching, because nothing else would show it except an account menu that no longer
 * matches the page around it.
 */
const css = readFileSync(join(process.cwd(), "app/styles/ledger.css"), "utf8");

/** The value of one custom property in `:root`. */
function token(name: string): string {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(root);
  if (!m) throw new Error(`:root has no --${name}`);
  return m[1].trim();
}

const v = clerkAppearance.variables ?? {};

describe("the Clerk appearance follows the ledger tokens", () => {
  it.each([
    ["colorBackground", "card"],
    ["colorForeground", "ink"],
    ["colorMutedForeground", "muted"],
    ["colorBorder", "line"],
    ["colorNeutral", "ink"],
    ["colorPrimary", "ink"],
    ["colorPrimaryForeground", "paper"],
    ["colorDanger", "red"],
    ["colorSuccess", "green-ink"],
    ["colorWarning", "amber-ink"],
    ["colorRing", "red"],
    ["colorShadow", "ink"],
  ])("%s matches --%s", (variable, name) => {
    expect(v[variable as keyof typeof v]).toBe(token(name));
  });

  it("passes no CSS variable, which Clerk cannot derive a shade from", () => {
    // Fonts are exempt: they are handed to CSS untouched, never parsed as a colour.
    const colours = Object.entries(v).filter(([k]) => k.startsWith("color"));
    expect(colours.length).toBeGreaterThan(8);
    for (const [, value] of colours) {
      expect(String(value)).not.toMatch(/var\(/);
    }
  });

  it("keeps the modal backdrop translucent, which Core 3 no longer does for you", () => {
    // Core 2 applied 15% opacity to this; Core 3 renders it exactly as given, and a flat ink
    // sheet would hide the page behind the modal rather than dim it.
    expect(String(v.colorModalBackdrop)).toMatch(/^rgba\(/);
  });

  it("uses the panel's corner radius rather than Clerk's default", () => {
    // Anchored to the start of a line: unanchored, `.panel` first matches a compound selector
    // that merely ends in it — `.panel + .panel`, which carries a margin and no radius.
    const panel = /(?:^|\n)\.panel\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const radius = /border-radius:\s*([^;]+);/.exec(panel)?.[1].trim();
    expect(radius).toBeDefined();
    expect(v.borderRadius).toBe(radius);
  });

  it("sets buttons in the mono face, as the rest of the interface does", () => {
    expect(String(v.fontFamilyButtons)).toContain("--font-mono");
    expect(String(v.fontFamily)).toContain("--font-sans");
  });
});
