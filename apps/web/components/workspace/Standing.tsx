import { standing } from "@/lib/v2/trustTiers";
import type { VerificationStatus } from "@sealedrfq/db/workspace";

/** The one place a verification status becomes words, so the directory and the profile agree. */
export function StandingBadge({ status }: { status: VerificationStatus }) {
  const s = standing(status);
  return (
    <span className={`badge ${s.cls}`} title={`${s.says} ${s.doesNotSay}`}>
      {s.label}
    </span>
  );
}
