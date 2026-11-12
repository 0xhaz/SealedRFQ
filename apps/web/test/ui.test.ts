import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "app/styles/ledger.css"), "utf8");

describe("clickable affordances", () => {
  it("gives every button a pointer cursor from a base rule", () => {
    // Browsers give <button> the default arrow, so before this rule each clickable thing had to
    // remember to set it per class and two had not. An element selector is the floor: a button
    // class added later is covered without anyone thinking about it.
    expect(css).toMatch(/\bbutton\s*\{[^}]*cursor:\s*pointer/);
    expect(css).toMatch(/\bbutton:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  });

  it("keeps the base rule weak enough for deliberate exceptions to win", () => {
    // `.btn:disabled` wants `default` and `.lj-run-btn:disabled` wants `wait`. Both are class
    // selectors, so they outrank the element rule — this only breaks if someone "tidies" the base
    // rule into something more specific.
    const base = css.search(/^button\s*\{/m);
    expect(base).toBeGreaterThan(-1);
    expect(css.slice(base, base + 120)).not.toMatch(/!important/);
  });
});

describe("printing one document from a busy page", () => {
  it("removes the rest of the page from flow rather than merely hiding it", () => {
    // `visibility: hidden` keeps an element's space. The first attempt used it and printed a
    // one-page invoice across six — five of them the tender page's layout, blank but still taking
    // paper. Only `display: none` reclaims the height, which is why the printable copy is
    // portalled out of the panel: nothing that must stay visible may have a hidden ancestor.
    expect(css).toMatch(/body\.printing-doc > \*:not\(\.print-sheet\)\s*\{[^}]*display:\s*none/);
    expect(css).not.toMatch(/body\.printing-doc \*\s*\{[^}]*visibility:\s*hidden/);
  });

  it("keeps the printable copy off the screen and on the paper", () => {
    expect(css).toMatch(/\.print-sheet\s*\{\s*display:\s*none/);
    expect(css).toMatch(/body\.printing-doc \.print-sheet\s*\{[^}]*display:\s*block/);
  });

  it("lets the document run onto a second page only if its text needs one", () => {
    const sheet = /body\.printing-doc \.print-sheet\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(sheet).toMatch(/max-height:\s*none/);
    expect(sheet).toMatch(/overflow:\s*visible/);
  });
});

/**
 * A button class has to work on an anchor, because half of them land on one.
 *
 * `<button>` is `inline-block` by default and carries no underline, so a rule that forgets both
 * properties looks complete until someone writes `<Link className="btn-primary">`. An anchor is
 * `display: inline`, where vertical padding does not contribute to line height: the padding spills
 * over whatever follows. In the inbox's Actions panel the button overlapped the caption beneath it
 * and wore an underline through its own label.
 *
 * Asserted against every button class rather than the two that were wrong, so the next one added
 * is covered without anyone remembering this.
 */
describe("button classes that may be used on a link", () => {
  const CLASSES = ["btn", "btn-primary", "btn-outline"];

  for (const name of CLASSES) {
    const body = new RegExp(`(?:^|\\n)\\.${name}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

    it(`declares a display for .${name}, so its padding takes up space`, () => {
      expect(body).not.toBe("");
      expect(body).toMatch(/display:\s*(inline-block|block|inline-flex|flex)/);
    });

    it(`removes the underline for .${name}, so a link does not keep one`, () => {
      expect(body).toMatch(/text-decoration:\s*none/);
    });
  }
});

/**
 * Panel insets come from a class, not from a repeated inline style.
 *
 * `style={{ padding: "0 20px 18px" }}` appeared twenty times across a dozen files. A magic value
 * repeated that often is a class nobody wrote, and its zero top was the part that cost something:
 * prose gets its 13px from `.panel > .note`, a button is not prose, so in the inbox's Actions
 * panel the button sat flat against the rule beneath "Actions". `.panel-body` carries it now, and
 * drops the top again after a note so the gap is not counted twice.
 *
 * Checked against the source rather than the stylesheet, because the failure is a copy reappearing
 * in a component where nobody will see it next to the rule it duplicates.
 */
describe("panel insets", () => {
  function tsx(dir: string): string[] {
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...tsx(p));
      else if (p.endsWith(".tsx")) out.push(p);
    }
    return out;
  }

  it("defines the inset once, with a top gap", () => {
    expect(css).toMatch(/(?:^|\n)\.panel-body\s*\{[^}]*padding:\s*13px\s+20px\s+18px/);
  });

  it("does not count the gap twice straight after a note", () => {
    expect(css).toMatch(/\.panel > \.note \+ \.panel-body[^{]*\{[^}]*padding-top:\s*0/);
  });

  it("has no component re-declaring the inset inline", () => {
    const offenders = [...tsx("app"), ...tsx("components")].filter((f) =>
      /padding:\s*"0 20px 18px"/.test(readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
