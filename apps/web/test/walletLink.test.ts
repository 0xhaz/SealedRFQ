import type { PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { linkMessage, verifyAndLink } from "../lib/v2/walletLink";

// Obviously fake: never a real key or account.
const ADDR = "0x00000000000000000000000000000000000000a1";
const base = { userId: "user-1", orgId: "org-1", address: ADDR, nonce: "n-1", signature: "0xabcd" };
const client = {} as PublicClient;

const deps = (over: Partial<Parameters<typeof verifyAndLink>[0]> = {}) => ({
  client,
  chainId: 5042002,
  link: vi.fn().mockResolvedValue("link-id"),
  verify: vi.fn().mockResolvedValue({ ok: true, accountType: "eoa", chainId: 5042002 }),
  ...over,
});

describe("linkMessage", () => {
  const m = linkMessage({ address: ADDR, chainId: 5042002, userId: "u", orgId: "o", nonce: "n" });
  it("binds address, chain, person, organisation and nonce", () => {
    for (const part of [ADDR, "eip155:5042002", "Account: u", "Organisation: o", "Nonce: n"]) {
      expect(m).toContain(part);
    }
  });
  it("differs for another person or organisation, so a signature cannot be reused across them", () => {
    const other = (o: object) =>
      linkMessage({ address: ADDR, chainId: 5042002, userId: "u", orgId: "o", nonce: "n", ...o });
    expect(other({ userId: "v" })).not.toBe(m);
    expect(other({ orgId: "p" })).not.toBe(m);
    expect(other({ nonce: "x" })).not.toBe(m);
  });
});

describe("verifyAndLink", () => {
  it("verifies against the server-built message and links with the reported account type", async () => {
    const d = deps({
      verify: vi.fn().mockResolvedValue({ ok: true, accountType: "contract", chainId: 5042002 }),
    });
    expect(await verifyAndLink(d, base)).toEqual({ status: "linked", accountType: "contract" });
    expect(d.verify).toHaveBeenCalledWith(
      expect.objectContaining({ message: linkMessage({ ...base, chainId: 5042002 }) }),
    );
    expect(d.link).toHaveBeenCalledWith(
      expect.objectContaining({ challengeId: "n-1", accountType: "contract", chainNamespace: "eip155" }),
    );
  });

  it("links nothing when the signature is refused", async () => {
    const d = deps({
      verify: vi.fn().mockResolvedValue({ ok: false, accountType: "eoa", chainId: 5042002, reason: "nope" }),
    });
    expect(await verifyAndLink(d, base)).toEqual({ status: "invalid", reason: "nope" });
    expect(d.link).not.toHaveBeenCalled();
  });

  it("reports an RPC outage as unreachable, never as an invalid signature, and links nothing", async () => {
    const d = deps({ verify: vi.fn().mockRejectedValue(new Error("could not query the chain")) });
    expect(await verifyAndLink(d, base)).toEqual({ status: "unreachable" });
    expect(d.link).not.toHaveBeenCalled();
  });

  it("maps a spent or mismatched challenge to a request for a new one", async () => {
    for (const msg of ["linkWallet: challenge is unknown, spent or expired", "linkWallet: challenge was issued for a different address"]) {
      const d = deps({ link: vi.fn().mockRejectedValue(new Error(msg)) });
      expect((await verifyAndLink(d, base)).status).toBe("challenge");
    }
  });

  it("does not swallow an unexpected database error", async () => {
    const d = deps({ link: vi.fn().mockRejectedValue(new Error("boom")) });
    await expect(verifyAndLink(d, base)).rejects.toThrow("boom");
  });

  it("refuses a non-address or non-hex signature before asking the chain", async () => {
    const d = deps();
    expect((await verifyAndLink(d, { ...base, address: "nope" })).status).toBe("invalid");
    expect((await verifyAndLink(d, { ...base, signature: "zz" })).status).toBe("invalid");
    expect(d.verify).not.toHaveBeenCalled();
  });
});
