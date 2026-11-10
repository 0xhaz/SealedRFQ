import { profileEditFromForm } from "@/lib/v2/profileForm";
import { describe, expect, it } from "vitest";

/** A filled form, as the browser would post it: checked boxes present as "on", unchecked absent. */
function form(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.append(k, v);
  return f;
}

describe("profileEditFromForm", () => {
  it("reads a filled form", () => {
    expect(
      profileEditFromForm(
        form({
          summary: "We move cold goods",
          website: "https://northwind.example",
          contact_email: "hello@northwind.example",
          contact_visibility: "public",
          discoverable: "on",
          country: "MY",
          can_buy: "on",
          can_supply: "on",
        }),
      ),
    ).toEqual({
      summary: "We move cold goods",
      website: "https://northwind.example",
      contact_email: "hello@northwind.example",
      contact_visibility: "public",
      discoverable: true,
      country: "MY",
      can_buy: true,
      can_supply: true,
    });
  });

  it("reads an absent checkbox as false, which is how a browser posts an unchecked box", () => {
    const edit = profileEditFromForm(form({ summary: "x" }));
    expect(edit.discoverable).toBe(false);
    expect(edit.can_buy).toBe(false);
    expect(edit.can_supply).toBe(false);
  });

  it('treats a literal "off" as unchecked rather than as a value', () => {
    // Nothing in the browser posts "off", but a hand-built request can, and "off" is truthy.
    const edit = profileEditFromForm(form({ discoverable: "off", can_buy: "false" }));
    expect(edit.discoverable).toBe(false);
    expect(edit.can_buy).toBe(false);
  });

  it("keeps the contact address organisation-only unless the value is exactly public", () => {
    // Fail closed: a typo or a tampered value must not publish an address nobody agreed to share.
    for (const v of ["Public", "PUBLIC", "", "organization", "everyone", "true"]) {
      expect(profileEditFromForm(form({ contact_visibility: v })).contact_visibility).toBe(
        "organization",
      );
    }
    expect(profileEditFromForm(form({ contact_visibility: "public" })).contact_visibility).toBe(
      "public",
    );
  });

  it("reads a missing text field as empty rather than as the string undefined", () => {
    const edit = profileEditFromForm(form({}));
    expect(edit.summary).toBe("");
    expect(edit.website).toBe("");
    expect(edit.contact_email).toBe("");
    expect(edit.country).toBe("");
  });

  it("reads an uploaded file as empty rather than coercing it to a name", () => {
    // form.get returns a File for a file input. String(File) would store "[object File]".
    const f = new FormData();
    f.append("summary", new File(["x"], "summary.txt"));
    expect(profileEditFromForm(f).summary).toBe("");
  });
});
