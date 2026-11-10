import { SIGNER_SCOPES, type Nomination, type SignerScope } from "@sealedrfq/db/signers";

/** Decimal strings only: a float would round an amount, and the database refuses anything else. */
const DECIMAL = /^[0-9]{1,20}(\.[0-9]{1,6})?$/;

export function parseNominationForm(
  form: FormData,
): { ok: true; value: Nomination } | { ok: false; error: string } {
  const walletLinkId = String(form.get("walletLinkId") ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(walletLinkId)) {
    return { ok: false, error: "choose a wallet" };
  }
  const scope = String(form.get("scope") ?? "") as SignerScope;
  if (!SIGNER_SCOPES.includes(scope)) return { ok: false, error: "choose what the signer may sign" };
  const minAmount = String(form.get("minAmount") ?? "").trim();
  const maxAmount = String(form.get("maxAmount") ?? "").trim();
  if (!DECIMAL.test(minAmount) || !DECIMAL.test(maxAmount)) {
    return { ok: false, error: "amounts must be plain numbers such as 0 or 2500.50" };
  }
  if (Number(minAmount) > Number(maxAmount)) {
    return { ok: false, error: "the band's minimum is above its maximum" };
  }
  const days = String(form.get("expiresInDays") ?? "").trim();
  let expiresAt: Date | null = null;
  if (days !== "") {
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 365) {
      return { ok: false, error: "expiry must be a whole number of days from 1 to 365, or empty" };
    }
    expiresAt = new Date(Date.now() + n * 86_400_000);
  }
  return { ok: true, value: { walletLinkId, scope, minAmount, maxAmount, currency: "USDC", expiresAt } };
}
