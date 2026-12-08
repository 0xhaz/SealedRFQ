import { readFileSync } from "node:fs";
import { pool } from "@sealedrfq/db";
import { chainTenders } from "@sealedrfq/db/chainTenders";
import { clarificationsFor } from "@sealedrfq/db/packClarifications";
import { addendaFor, packVersions } from "@sealedrfq/db/packs";
import { myOrganizations, supplierDirectory, visibleRequests } from "@sealedrfq/db/workspace";

const s = JSON.parse(
  readFileSync(
    "/Volumes/extreme/Projects/Hackathons/SealedTender/packages/db/scripts/seed-demo-state.json",
    "utf8",
  ),
);
const { userId, buyer, nordwind, baltic } = s.ids;

console.log("── organisations this user may act for");
for (const o of await myOrganizations(userId))
  console.log(`   ${o.name}  ${o.country || "--"}  buy=${o.can_buy} supply=${o.can_supply}`);

console.log("\n── what the BUYER sees in its inbox");
for (const r of await visibleRequests(userId, buyer))
  console.log(`   ${r.type} ${r.status.padEnd(9)} responses=${r.response_count}  ${r.title}`);

console.log("\n── what NORDWIND sees in its inbox");
for (const r of await visibleRequests(userId, nordwind))
  console.log(`   ${r.type} ${r.status.padEnd(9)} ${r.org_name ?? "(buyer hidden)"}  ${r.title}`);

console.log("\n── chain links the buyer holds");
for (const c of await chainTenders(userId, buyer))
  console.log(
    `   rfq ${String(c.rfqId).padEnd(3)} chain ${c.chainId} ${c.registry.slice(0, 10)}…  ${c.txHash.slice(0, 12)}…`,
  );

console.log("\n── supplier directory (as the buyer)");
for (const o of await supplierDirectory(userId, buyer, {}))
  console.log(`   ${o.name}  ${o.country}  ${(o.capabilities ?? []).join(", ")}`);

const k = s.requests.bidding;
console.log(`\n── pack history of "1,200 handheld barcode terminals" (buyer)`);
for (const v of await packVersions(userId, buyer, k.requestId))
  console.log(
    `   v${v.ordinal} ${v.manifestRoot.slice(0, 14)}… closes ${new Date(v.deadlineAt).toISOString()}`,
  );
for (const a of await addendaFor(userId, buyer, k.requestId))
  console.log(`   addendum ${a.number}: ${a.summary.slice(0, 70)}…`);

console.log("\n── clarification register as NORDWIND sees it");
for (const c of await clarificationsFor(userId, nordwind, k.requestId)) {
  console.log(`   Q ${c.question.slice(0, 62)}…`);
  console.log(`   A ${(c.answer ?? "(not yet answered)").slice(0, 62)}…`);
}
await pool.end();
