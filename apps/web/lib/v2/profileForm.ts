import type { ProfileEdit } from "@sealedrfq/db/workspace";

/**
 * Read a company-profile edit out of posted form data.
 *
 * Separated from the server action so it can be tested without Clerk or a database. The validation
 * that matters lives in `updateCompanyProfile`, next to the column constraints it mirrors; this is
 * only the translation, and the two things it gets wrong silently are both encoded below.
 *
 * An unchecked checkbox is **absent** from form data, not `"off"`. A naive read would therefore turn
 * every absent box into `false`, which is correct on submit and wrong anywhere a partial form is
 * posted — so the three booleans here mean "the box was present and checked" and nothing else. The
 * select is narrowed the same way: anything that is not exactly `public` keeps the contact address
 * inside the organisation, because a typo must not publish an address nobody agreed to publish.
 */
export function profileEditFromForm(form: {
  get(name: string): FormDataEntryValue | null;
}): ProfileEdit {
  const text = (name: string) => {
    const v = form.get(name);
    return typeof v === "string" ? v : "";
  };
  const checked = (name: string) => form.get(name) === "on";
  return {
    summary: text("summary"),
    website: text("website"),
    contact_email: text("contact_email"),
    contact_visibility: form.get("contact_visibility") === "public" ? "public" : "organization",
    discoverable: checked("discoverable"),
    country: text("country"),
    can_buy: checked("can_buy"),
    can_supply: checked("can_supply"),
  };
}
