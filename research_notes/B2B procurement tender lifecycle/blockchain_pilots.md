# Blockchain and Sealed-Bid Electronic Procurement Systems: Implementations, Outcomes and Omitted Process Steps

> Research conducted 2026-11-12. Methodological caveat up front: the evidence base is thin and asymmetric. There are many announcements, proposals and prototype papers, and very few published evaluations. Where a claim below rests on a secondary source, a self-report by the implementing agency, or a search-engine extraction of a page that blocked direct retrieval, it is marked as such.

## Q1. What government or large-enterprise blockchain procurement pilots have actually run, and what were the stated results?

### Takeaway
Only three real-world public procurement deployments are consistently named in the critical literature — Aragon (Spain), Colombia, and Peru — and all three are narrower than the "blockchain procurement" label suggests. ProZorro (Ukraine) and Estonia, which are often cited in the same breath, do **not** use blockchain for procurement at all; the rest of the field is prototypes, pre-commercial procurement of blockchain (not procurement *on* blockchain), and papers.

### Cited Findings

**The canonical three (Aragon, Colombia, Peru)**
- Pedro Telles, "Existing and potential use cases for blockchain in public procurement" (SSRN, Dec 2022) identifies three real public procurement cases — Aragon (Spain), Colombia and Peru — and states that the first two **did not pass from the pilot stage**, while Peru's **was deployed in production** — [SSRN 4293311](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4293311). *(Caveat: the SSRN page returned HTTP 403 to direct retrieval; this characterisation comes from search-engine extraction of the abstract page and should be verified against the paper itself.)*
- Telles characterises the Aragon trial as **only a mechanism to timestamp the delivery of bids** — materially narrower than the Aragon government's own description of registering bids on-chain and evaluating them automatically — [SSRN 4293311](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4293311); contrasted with [Blockchain Services ES](https://www.blockchainservices.es/novedades/aragon-pionera-europea-en-adjudicaciones-con-blockchain/), which reports Aragon awarding a contract through blockchain with an algorithm issuing the award proposal.
- The Aragon General Directorate of Contracting's project — "register the bids received for public contracts and evaluate them in an automated way" — is listed with status **"In development"** in the IPS-X case database, an entry that is undated — [IPS-X case 70001](https://ipsoeu.github.io/ips-explorer/case/70001.html).

**Colombia (WEF / IDB / Inspector General, 2020)**
- The World Economic Forum partnered with Colombia's Office of the Inspector General (Procuraduría) and the Inter-American Development Bank to build an **Ethereum-based (permissionless)** procurement transparency system, with engineers from the National University of Colombia; the target domain was the **national school meals programme (PAE)**, a historic locus of procurement corruption — [CoinDesk, 17 Jun 2020](https://www.coindesk.com/policy/2020/06/17/colombian-government-and-wef-weigh-public-ethereum-in-bid-to-fight-corruption); [Cointelegraph](https://cointelegraph.com/news/wef-hopes-to-stamp-out-corruption-with-colombian-blockchain-trial).
- The Colombian design ("Transparency Project") had three stated objectives: (1) **non-alterability of tenders** — tender documents cannot be modified after publication except through a separate entry; (2) **traceability** — "bidders will submit encrypted proposals that will be stored in a decentralized storage system so that, in case they are modified or manipulated, there is a record of what each of the bidders presented, modified or attempted to manipulate. No proposal will be submitted after the closing of the bidding process, and this term may not be modified or altered after its expiration"; (3) **automatic evaluation of offers** against minimum/enabling requirements, with scoring criteria evaluated "automatically by the system or manually… if it is done manually, the record of the scrutiny and assessment… will remain in the system" — [CMS Law, Aug 2020](https://cms.law/en/col/publication/implementation-of-blockchain-in-public-procurement-to-reduce-corruption-risk), quoted in [Sava & Dragoș, TRAS 66E (2022), pp. 104-105](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- June 2020 coverage said the proof of concept "will be piloted in a live procurement auction for goods and services supplied to Colombia's national university later this year" — [CoinDesk, 17 Jun 2020](https://www.coindesk.com/policy/2020/06/17/colombian-government-and-wef-weigh-public-ethereum-in-bid-to-fight-corruption). A later systematic review says the PoC "was tested in a live procurement auction in Colombia in 2020" but reports **no results** — [MDPI Information 17(3) 235](https://www.mdpi.com/2078-2489/17/3/235).
- The WEF's own conclusion was that the case for a blockchain solution is **"equivocal"** given current technology limits, while endorsing "cautious enthusiasm and thoughtful experimentation"; reported drawbacks included **scalability and vendor anonymity** — [Global Government Forum](https://www.globalgovernmentforum.com/colombian-blockchain-trial-cause-for-cautious-optimism-says-wef/).
- A specific legal friction: **Colombian procurement law requires vendors bidding for contracts to be anonymous**, which cuts against a public, auditable on-chain bid record — [CoinJournal](https://coinjournal.net/news/wef-exploring-blockchain-based-project-to-reduce-corruption-in-public-procurement/).

**Peru (Perú Compras / LACChain, from 2018-2019)**
- Perú Compras, Peru's central purchasing body, states it is the first state entity to use blockchain and smart contracts in e-procurement, applied to **centralised procurement and electronic catalogues**, reporting positive effects on cost, duration, competition, corruption and bureaucracy — [Perú Compras notice, Dec 2019](https://www.gob.pe/institucion/perucompras/noticias), summarised in [Sava & Dragoș, TRAS 66E (2022), p. 104](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Self-reported figures: procedure duration reduced to a minimum of **6.6 days**; submitted tenders raised to **70.8 per purchase** versus **3 offers** in the classic procedure; savings of over **S/711 million** — [Perú Compras notice, Dec 2019](https://www.gob.pe/institucion/perucompras/noticias) via [Sava & Dragoș (2022)](https://rtsa.ro/tras/index.php/tras/article/download/698/693). **These are agency self-reports, not an independent evaluation.**
- The Peruvian system runs on **LACChain, a permissioned blockchain with nodes managed by the Inter-American Development Bank** — [Peru Reports, 2019](https://perureports.com/), via [Sava & Dragoș (2022)](https://rtsa.ro/tras/index.php/tras/article/download/698/693). Citizen monitoring is via **Peru Observa**, a conventional open-data portal.

**ProZorro / DOZORRO (Ukraine) — not blockchain**
- An EBRD *Law in Transition* article (2025) argues that **open-source ProZorro obtains the benefits people associate with blockchain without actually using blockchain** — [EBRD LiT 2025](https://www.ebrd.com/content/dam/ebrd_dxp/assets/pdfs/legal-transition/Law%20in%20Transition%20journal/LiTJ%202025/ebrd-lit25-the-impact-of-the-prozorro-procurement-system-on-the-ukrainian-economy.pdf).
- DOZORRO is an **analytics and civil-society feedback layer**, not a ledger: machine-learning risk scoring replaced an earlier rule-based approach, with the largest detection gains in tenders featuring **unfounded winner selection, groundless disqualification, and suspected participant collusion**, and the most violations found in the most expensive tenders — [Transparency International Ukraine](https://ti-ukraine.org/en/news/dozorro-artificial-intelligence-to-find-violations-in-prozorro-how-it-works/).
- OECD OPSI reports that **one-third of cases reviewed by DOZORRO's community of experts are resolved either before or after award**, with 930,000+ unique users and 84,000+ feedback inputs as of March 2019 — [OECD OPSI](https://oecd-opsi.org/innovations/dozorro/).
- Reported 2023 competitive-procurement savings of **UAH 64.4 billion (~$1.6bn), over 10%** — [Kyiv Independent opinion piece](https://kyivindependent.com/opinion-how-corrupt-is-public-procurement-in-ukraine/). Advocacy-adjacent source; treat as indicative.

**Estonia — blockchain, but not in procurement**
- Estonia's blockchain (KSI hash-linked timestamping) is used in the broader digitalisation reform — e-ID, e-residency, X-Road — **not** in the award of public contracts; Sava & Dragoș cite it only as "incipient use of blockchain in EU countries" and state that **in the EU, where transparent e-procurement systems exist, smart contracts have not yet been piloted** — [Sava & Dragoș, TRAS 66E (2022), p. 108](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

**EU Commission — procurement *of* blockchain, not procurement *on* blockchain**
- The European Blockchain Pre-Commercial Procurement launched **October 2021**; Phase 1 (solution design) was completed by **7 contractors** and Phase 2A (prototype development and lab testing) by **5 contractors** — [EC Digital Strategy](https://digital-strategy.ec.europa.eu/en/news/european-blockchain-pre-commercial-procurement). This was a PCP to build EBSI infrastructure, not a procurement-award use case.
- Governance of EBSI transferred from the European Blockchain Partnership to **Europeum-EDIC, created May 2024** by a consortium of nine member states — [EBSI governance](https://ebsi.eu/governance); [Global Government Finance](https://www.globalgovernmentfinance.com/eu-nations-back-europeum-entity-to-drive-blockchain-for-public-services/). A **February 2026** Commission newsletter states the Commission **will cease providing services for EBSI from February 2026** as the Europeum transition finalises — [EC newsroom item 920751](https://ec.europa.eu/newsroom/digital/redirection/item/920751).

**World Bank**
- There is **no dedicated World Bank report on blockchain in public procurement**. A World Bank procurement-network blog records a Trust Fund idea to build a global procurement database on blockchain; after consulting industry groups and the Bank's own ITS Technology & Innovation Lab, the conclusion was that **"aggregate 'macro' data for our database doesn't fit the blockchain paradigm"** — [World Bank Procurement Network blog](https://wbnpf.procurementinet.org/featured/blockchain-lessons-procurement).
- The Bank's adjacent blockchain work (disbursement traceability, Nov 2020; blockchain interoperability, 2021) is **not procurement-specific** — [Exploring Blockchain for Disbursement Traceability](https://documents1.worldbank.org/curated/en/717681616478065638/txt/Exploring-Blockchain-for-Disbursement-Traceability-Outcome-Report.txt); [Blockchain Interoperability](https://documents1.worldbank.org/curated/en/373781615365676101/pdf/Blockchain-Interoperability.pdf).

### Inferences
- The field's "pilot" vocabulary systematically overstates scope. Two of the three real deployments reduce, on inspection, to (a) timestamping bid submission (Aragon) and (b) running a conventional e-catalogue on a bank-operated permissioned ledger (Peru). Only Colombia attempted the full sealed-bid-plus-automated-evaluation pattern, and it was a PoC.
- The cleanest natural experiment available argues against blockchain: Ukraine achieved the headline transparency and savings outcomes with an **open-source, open-data, centralised** system plus an analytics/feedback layer, no ledger involved.

### Gaps
- **No UNDP blockchain procurement pilot surfaced.** I found no UNDP procurement-on-blockchain pilot in these searches. Either it does not exist as a distinct named project or it is not documented in retrievable sources. Flagged as unverified rather than absent.
- **No Mexico or Ukraine blockchain *procurement* pilot confirmed.** A 2026 ResearchGate study of Mexico/Colombia/Chile reports a **40% reduction in administrative processing time** and **no discrepancies in evaluation calculations** for Colombia, describing the pilot as covering **only 50 tenders** — [ResearchGate 400522993](https://www.researchgate.net/publication/400522993_Blockchain_en_la_Contratacion_Publica_Analisis_del_Potencial_Transformador_y_Barreras_de_Implementacion_en_Mexico_y_America_Latina). **I could not verify these figures against any primary evaluation and they conflict with the WEF's "equivocal" framing. Do not rely on them.**
- The primary WEF report PDF (`WEF_Blockchain_Government_Transparency_Report.pdf`) could not be retrieved (server returned HTML to curl). Only its **supplementary research** volume was obtained in full text.

---

## Q2. What became of them — production, abandoned, quietly shelved? What did published evaluations conclude?

### Takeaway
There is **no published formal evaluation of any of the three named deployments**. Aragon and Colombia stopped at pilot stage (per Telles, Dec 2022) and went quiet after 2020; Peru's remains the only claimed production system, and its evidence is entirely self-reported. The one authoritative institutional verdict in hand — the WEF's own — is that the case is "equivocal."

### Cited Findings
- Aragon and Colombia **did not pass from the pilot stage**; Peru was deployed in production — [SSRN 4293311](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4293311) (via search extraction; see caveat above). As of Dec 2022.
- **Colombia went quiet after mid-2020.** The pilot was announced in June 2020 for a live procurement auction at the National University of Colombia "later this year." I found **no results publication, no evaluation, and no follow-on rollout** in any source dated after 2020. A 2025 systematic review mentions it only descriptively, "aiming to make each step visible and auditable to prevent graft," and **reports no outcomes** — [MDPI Information 17(3) 235](https://www.mdpi.com/2078-2489/17/3/235).
- **Aragon went quiet after circa 2019-2020**; its only durable status record is an undated "In development" database entry — [IPS-X case 70001](https://ipsoeu.github.io/ips-explorer/case/70001.html).
- **Peru's status as of 2026 is unconfirmed.** Every substantive figure traces to a single December 2019 Perú Compras notice. No independent evaluation, and no post-2022 status report, was found.
- The WEF concluded the blockchain case was **"equivocal"** — [Global Government Forum](https://www.globalgovernmentforum.com/colombian-blockchain-trial-cause-for-cautious-optimism-says-wef/).
- CMS Law's contemporaneous legal note on Colombia warned that **"the implementation of a blockchain-based public procurement system cannot ensure transparency by itself"** and needs policy and regulatory support — [CMS Law, Aug 2020](https://cms.law/en/col/publication/implementation-of-blockchain-in-public-procurement-to-reduce-corruption-risk).
- A contemporary critique of the WEF report argued that **many of the corruption practices it targets could be addressed through improved conventional digital procurement platforms rather than blockchain** — [anticor.world](https://anticor.world/en/main/news_page/blockchainbased_public_procurement_to_reduce_corruption_wef_report_).
- Sava & Dragoș's verdict on Colombia: **"the system in Colombia resembles very much the regular e-procurement systems in Europe. For instance, Romania's SEAP… insures exactly the same features — non-alteration of bids, traceability and automatic evaluation of tenders (price). So, the question is whether the smart contract system in Colombia is anything else than a functional e-procurement system."** — [TRAS 66E (2022), p. 105](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Their broader conclusion: **"at this point, the hype around using smart contracts and blockchain in public procurement is a bit unsubstantiated,"** and **"one could argue that the smart contract does not bring more to the EU table than what the existing procurement systems provide in terms of efficiency."** — [TRAS 66E (2022), pp. 108-109](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Blockchain is implemented in e-procurement specifically in **systems that lack a functional, efficient, used e-procurement portal, "such as Peru or Columbia"**, while in the EU, with transparent e-procurement already in place, **"smart contracts have not yet been piloted"** — [TRAS 66E (2022), p. 108](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

### Inferences
- The pattern is consistent with blockchain procurement being adopted where it substitutes for *absent* e-procurement rather than where it improves on *existing* e-procurement — which also means the reported gains (Peru's 6.6 days, 70.8 bids/purchase) are plausibly gains from **digitisation**, not from the ledger. No study found isolates the ledger's marginal contribution.
- "Went quiet" is the dominant outcome. Nothing in the record shows a formal abandonment announcement for Aragon or Colombia; they simply stop appearing in sources after 2020, and the most careful survey (Telles 2022) records them as never having left pilot.

### Gaps
- No post-mortem document exists for any named pilot. No implementing body published why Colombia or Aragon did not scale.
- Whether Perú Compras still runs the blockchain component in 2026 is unverified.

---

## Q3. How do cryptographic sealed-bid schemes work in practice, and what are the known failure modes?

### Takeaway
Four families are used: commit-reveal, timed-release/time-lock puzzles, threshold decryption committees, and MPC/TEE. Each trades one failure mode for another; the literature's own scorecard shows **no prior protocol achieves simultaneous release**, and commit-reveal's non-revelation problem is structural — a blockchain **cannot compel a reveal**, so every design falls back on economic penalties or a trusted opener.

### Cited Findings

**Commit-reveal and non-revelation**
- **Blockchains cannot force any user to reveal their committed bid**, so protocols must rely on incentives such as penalties — [Riggs: Decentralized Sealed-Bid Auctions, Tyagi et al., IACR ePrint 2023/1336](https://eprint.iacr.org/2023/1336.pdf) (ePrint PDF returned 403 to direct retrieval; characterisation from search extraction).
- Non-revelation reintroduces a **"free option"**: a bidder can withhold their reveal once others' bids leak — [Censorship-Resistant Sealed-Bid Auctions on Blockchains, arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- ENS's commit-reveal auctions "showed feasibility but exposed **latency, inclusion fees for losing bidders, and reveal-phase manipulation**" — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- **Known reveal deadlines cause bid clustering** and give block proposers temporary inclusion power, enabling **selective censorship or timing bias**; one slot of proposer-induced delay is about **12 seconds** on Ethereum — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- Multi-round designs add operational overhead and **incentives to delay or withhold reveals** — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).

**Deposits as the penalty mechanism, and their side effects**
- A user who fails to reveal a committed bid **forfeits the deposit**; deposits also prevent a bidder submitting multiple bids and selectively revealing only the most favourable one. If the minimum deposit is large enough, a non-revealer pays at least a set amount per auction (the **"No Free Bid Withdrawal"** property) — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- **Deposits leak information**: a public deposit is an **upper bound on the hidden bid** — [sealed-fe Vickrey implementation notes](https://github.com/meerpasha59-bit/sealed-fe). *(Low-authority source — a GitHub project — but the mechanism is self-evidently correct.)*
- Deposit-free alternative: **ZeroAuction** claims to be "the first blockchain-based sealed-bid auction solution without a deposit requirement," deferring execution of encrypted transactions until a **consensus-level timeout**, so bidders interact with the chain only once — [ZeroAuction, WTSC 2024](https://fc24.ifca.ai/wtsc/WTSC24_3.pdf); [Springer chapter](https://link.springer.com/chapter/10.1007/978-3-031-69231-4_12).

**Threshold decryption committees**
- With encrypted mempools / threshold decryption, **hiding depends entirely on the threshold: if the decryption committee colludes or is compromised, all bids are exposed** — [arXiv:2606.14939, §7](https://arxiv.org/html/2606.14939).

**Timed-release / time-lock**
- **Riggs uses time-lock puzzles to ensure eventual revelation** — i.e. it removes the non-revelation problem by making the bid openable without the bidder's cooperation — [arXiv:2606.14939](https://arxiv.org/html/2606.14939) summarising [Riggs](https://eprint.iacr.org/2023/1336.pdf). This is also the **forced-disclosure** failure mode: if anyone can eventually open the bid, confidentiality is bounded by the puzzle's work parameter, and losing bids become permanently exposed.
- **Cryptobazaar and ZeroAuction** use encrypted bids with delayed decryption, but remain exposed to **short-term censorship risk and inclusion costs for losing bids** — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).

**Semi-trusted auctioneers, TEEs, MPC**
- Semi-trusted auctioneers with verifiable computation, trusted hardware enclaves, and MPC are all characterised as **systems that rely on a trusted party** — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- Confidential-compute / cross-chain variants exist — [arXiv:2510.19491](https://arxiv.org/pdf/2510.19491) — and publicly verifiable privacy-preserving auctions — [WTSC 2023](https://fc23.ifca.ai/wtsc/WTSC23_5.pdf).

**The field's own scorecard**
- Table 2 of the censorship-resistance paper rates six prior protocols on four properties (Hiding, Simultaneous Release, No Free Withdrawal, APE). **Every prior protocol is marked ✗ for Simultaneous Release and APE (atomic/anti-proposer-exclusion), and only partially achieves Hiding** — [arXiv:2606.14939](https://arxiv.org/html/2606.14939). *(2026 preprint; self-interested comparison table, but the ✗ pattern is consistent with the rest of the literature.)*

**Open auction formats, for contrast**
- English auctions on-chain suffer **frontrunning and sniping** because bids are publicly visible; mitigations include randomised or extended closing times, e.g. Polkadot's candle auction. Dutch auctions reduce interaction and settle faster (MakerDAO liquidations) — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).

### Inferences
- The failure modes split cleanly into two camps, and a procurement system must pick its poison: (a) **bidder-cooperative opening** (commit-reveal) → non-revelation, free options, bid clustering, reveal-phase censorship, and reliance on deposits that themselves leak bid magnitude; (b) **non-cooperative opening** (time-lock, threshold, TEE, MPC) → a trust assumption in a committee/enclave/puzzle parameter, plus forced eventual disclosure of losing bids.
- Deposit forfeiture is a poor fit for public procurement specifically: it is a flat penalty per auction, so a bidder whose option value from withholding exceeds the deposit will still withhold. Sizing the deposit to the bid's option value requires knowing the bid, which is the thing being hidden.
- Nothing in this literature addresses the procurement-specific need for a **lawfully compelled disclosure** path — an audit body, review tribunal or court ordering production of a bid. Threshold decryption is the only family that could support it, and it is exactly the family whose security collapses on committee collusion.

### Gaps
- I did not find peer-reviewed work on **key loss** by bidders as a distinct failure mode in sealed-bid procurement (as opposed to wilful non-revelation). Operationally they are indistinguishable on-chain, which is itself a finding, but I found no source that says so explicitly.
- I found no study measuring real-world non-revelation rates in a deployed sealed-bid blockchain system.

---

## Q4. The "last-mile" problem: tying an on-chain record to off-chain documents and real-world identity

### Takeaway
This is the most consistently identified unsolved problem. The ledger can prove *when* a hash was committed and that it has not changed since; it cannot prove the document is authentic, that the uploader was entitled to submit it, or that the named supplier exists. Mitigations (signatures, trusted issuers, decentralised oracles) relocate the trust rather than remove it.

### Cited Findings
- Smart contracts cannot trigger off-chain effects without **oracles**, and **"the oracle can only be as good as the data it relies on"** and can itself be manipulated — Prof Albert Sanchez-Graells, ["A Governance Revolution or Costly Distraction? Reassessing the promises of blockchain for public procurement governance," University of Bristol Law School, 11 Dec 2019 (updated 23 Mar 2020)](https://legalresearch.blogs.bris.ac.uk/2019/12/a-governance-revolution-or-costly-distraction-reassessing-the-promises-of-blockchain-for-public-procurement-governance/), drawing on his "Data-driven procurement governance: two well-known elephant tales" (2019) 24(4) *Communications Law*.
- **"Due to the oracle problem, the blockchain cannot verify the authenticity of a document"** — nor whether the uploader has the right to submit it; digital signatures are the proposed mitigation for notarisation/records use cases — [Frontiers in Blockchain, 2025](https://www.frontiersin.org/journals/blockchain/articles/10.3389/fbloc.2025.1682623/full).
- Oracle reliability is **"strictly dependent on the trustworthiness of external data sources"** — the classic GIGO problem — [Frontiers in Blockchain, 2025](https://www.frontiersin.org/journals/blockchain/articles/10.3389/fbloc.2025.1682623/full).
- A dishonest participant **can report false information and the blockchain records it immutably** — [Ecosire, "Blockchain for Supply Chain Transparency: Beyond the Hype"](https://ecosire.com/blog/blockchain-supply-chain-transparency). *(Practitioner blog; the point is well attested elsewhere.)*
- **"Current blockchain oracle services are often provided by third-party companies. These oracle services usually require additional commission fees, and a single oracle may suffer from a single point of failure."** Proposed fixes: decentralised oracle networks and witness mechanisms for verifying delivery — [Integration of Blockchain and Auction Models: A Survey, arXiv:2110.12534](https://arxiv.org/pdf/2110.12534).
- Smart contracts **cannot directly call external APIs without risking divergent results across nodes**, which is why off-chain identity data must be bridged — [USPTO 11,646,897, off-platform-resolved data as input to on-chain execution](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11646897).
- On identity and eligibility specifically in the EU: economic operators currently self-declare absence of exclusion grounds and conformity with selection criteria **a priori** via the **European Single Procurement Document (ESPD)**, and authorities verify against original documents **a posteriori**. Automating this requires the chain to reach the **original underlying documents** (e.g. tax, social security, criminal records registries) in real time — [Sava & Dragoș, TRAS 66E (2022), pp. 103-104](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Colombia's design illustrates the split architecture that creates the last mile: encrypted proposals stored in a **decentralized storage system** with the chain holding only the tamper-evidence record — [CMS Law](https://cms.law/en/col/publication/implementation-of-blockchain-in-public-procurement-to-reduce-corruption-risk) via [Sava & Dragoș (2022)](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- The WEF notes the broader form of this problem for registries: blockchain **"cannot formalize property ownership or solve ineffective governance"**; jurisdictions with "non-existent, incomplete or incorrect" registries must first gather, clean and digitise the information before a ledger can function — [WEF, *Exploring Blockchain Technology for Government Transparency* (Supplementary Research), p. ~14](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf). Applied to procurement: a ledger over an unverified supplier registry inherits the registry's errors.
- The WEF's parallel finding on beneficial ownership registries is directly relevant to supplier identity: **existing registries "overwhelmingly lack adequate verification systems"** and most countries "still do not require companies to maintain beneficial ownership information themselves" — [WEF Supplementary Research](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf).

### Inferences
- For a sealed-bid procurement app, the last mile has three distinct legs, and they fail differently: (1) **document integrity** — solvable by hash commitment, genuinely a blockchain strength; (2) **document authenticity/provenance** — requires a signing authority or trusted issuer, i.e. a PKI, not a ledger; (3) **bidder legal identity and eligibility** — requires live reads from authoritative government registries, which is an integration problem with no cryptographic shortcut.
- The only one of the three that an on-chain system solves on its own is the one that conventional e-procurement already solves adequately with timestamped audit logs plus qualified e-signatures.

### Gaps
- I found no procurement-specific empirical study of last-mile failures (e.g. mismatched hashes, lost off-chain blobs, decentralised storage unavailability at audit time). The procurement-adjacent evidence is all from supply-chain and notarisation literature.

---

## Q5. What do critical analyses say blockchain procurement gets wrong or fails to address?

### Takeaway
The critical literature converges on one structural claim: **blockchains work on complete contracts, and procurement is an incomplete-contracting domain.** The specific steps named as unaddressed are clarification and amendment of the tender, discretionary/qualitative evaluation, negotiation procedures, contract modification, force majeure, suspension, ineffectiveness as a sanction, dispute resolution and review/remedies.

### Cited Findings

**Incomplete contracts and transaction costs (Sanchez-Graells)**
- Converting contracts into "if/then" clauses is a form of **"salami-slicing"** that can **sharply raise negotiation and drafting costs**, and fails because blockchains **"only work on complete contracts," while real-world contracts are incomplete** — [Sanchez-Graells, Bristol Law School, Dec 2019](https://legalresearch.blogs.bris.ac.uk/2019/12/a-governance-revolution-or-costly-distraction-reassessing-the-promises-of-blockchain-for-public-procurement-governance/).
- The tamper-proof model is public, permissionless, proof-of-work. **"The public sector can hardly be expected to surrender control over the procurement system,"** so public bodies use permissioned chains — which **require centralised control, inviting distrust and corruption risk, and limit added value**. Environmental concerns push toward PoS/PoA, which **centralises decision-making further** — [ibid.](https://legalresearch.blogs.bris.ac.uk/2019/12/a-governance-revolution-or-costly-distraction-reassessing-the-promises-of-blockchain-for-public-procurement-governance/)
- DLTs suited to the public sector offer **limited advantages over "alternative sophisticated databases,"** and smart contracts do not change this. **Data protection compliance difficulties** add to the cost burden. Conclusion: the case **"remains largely dubious,"** with a risk that blockchain solutions become **"new white elephants sucking up public resources"** — [ibid.](https://legalresearch.blogs.bris.ac.uk/2019/12/a-governance-revolution-or-costly-distraction-reassessing-the-promises-of-blockchain-for-public-procurement-governance/)

**Clarification and amendment (Telles)**
- Telles objects to the typical design rule that **"the tendering Organisation cannot change the tender once it is placed on the blockchain."** Under that rule, **any fix or answer to a bidder's question forces a new tender**, which he calls inefficient and disproportionate; he proposes the contracting body be able to amend on-chain provided every state change is timestamped and tracked — [Telles.eu, "Some comments on 'Fair and Transparent Blockchain based Tendering Framework'"](https://www.telles.eu/some-comments-on-fair-and-transparent-blockchain-based-tendering-framework-paper/).
- He also objects to modelling the whole procedure as a smart contract: the on-chain steps between launching and awarding a tender are **pre-contractual** — they may create some obligations depending on jurisdiction, but they are not contractual. **The contract is the end result, typically between the contracting body and the winning supplier, not all procedure participants** — [ibid.](https://www.telles.eu/some-comments-on-fair-and-transparent-blockchain-based-tendering-framework-paper/)

**Discretion and qualitative award criteria (Sava & Dragoș)**
- **"Selection criteria, just as contract award criteria, embody to some extent a degree of subjective appreciation. In order to work, the formula of the smart contract should be expressed in a mathematically measurable manner."** Staff experience in months/years, delivery date and completion period are automatable; **Directive 2014/24 Art. 67(2) criteria — "quality, including technical merit, aesthetic and functional characteristics, accessibility, design for all users, social, environmental and innovative characteristics" — "are more difficult to verify using a mathematically verifiable formula," with aesthetics the most subjective** — [TRAS 66E (2022), pp. 103-104](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- **"The award of public contracts is a unilateral procedure, organized by state authorities according to specific rules"**; treating both the award procedure and the contract execution as one "smart contract" is **"debatable"** — [TRAS 66E (2022), p. 103](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

**Negotiation procedures**
- **"The systematic use of blockchain technology is more appropriate in signing contracts for procedures without negotiation (open or restricted procedure)."** For competitive procedure with negotiation or competitive dialogue it is only "possible to foresee" use **once the results of such negotiations are known** — i.e. the negotiation itself happens off-system — [TRAS 66E (2022), p. 103](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

**Suspension, ineffectiveness, remedies, court control**
- Sava & Dragoș pose the unanswered questions directly: **"One should question how the ineffectiveness of the contract as a sanction could be applied in the case of a smart contract. Would that be an automatic decision taken by the blockchain platform when certain conditions are met? Can this decision be challenged in court? Who oversees the incidents that occur during the automatic execution of the contract? Along the same lines, is the suspension of a smart public contract possible?"** Their position: **"the control of the courts or review bodies should be maintained in case of smart contracts"** — [TRAS 66E (2022), p. 107](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- On remedies: **16 EU countries have specialised first-instance procurement review bodies**; these bodies **"would have to examine… issues revolving around the smart contract, therefore requiring increased competences,"** making specialised training of courts and review bodies more important — [TRAS 66E (2022), p. 107](https://rtsa.ro/tras/index.php/tras/article/download/698/693), citing [EC, National Review Systems in the Area of Public Procurement](https://single-market-scoreboard.ec.europa.eu/).
- Automated execution requires the smart contract to have **access to the contracting authority's payment system**, obliging payment as soon as works/services are provided **"the blockchain system being the only verification possible"** — [TRAS 66E (2022), p. 107](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

**Contract modification and force majeure**
- A comparative legal analysis notes that **full automation cannot address all legal contingencies**, listing **contract modification, force majeure, dispute resolution, and administrative discretion** as areas where challenges remain even on private blockchains, and that **judicial discretion may still require human intervention** — [ResearchGate 397748069, "Blockchain and Smart Public Procurement Contracts: A Comparative Legal Analysis"](https://www.researchgate.net/publication/397748069_Blockchain_and_Smart_Public_Procurement_Contracts_A_Comparative_Legal_Analysis_of_Digital_Transformation_in_the_Public_Sector). *(Not confirmed peer-reviewed; treat as secondary.)*

**Immutability vs error correction (WEF)**
- **"The immutability of blockchain presents both a blessing and a curse — it reduces opportunities for self-serving information manipulation, but it also makes errors irreversible. Many of the blockchain applications above would need to establish a system for error correction and input adjustment to remedy incorrect or outdated information from the public eye."** Relatedly, **"the transparency–confidentiality balance in governmental applications… is a sensitive one"** — [WEF Supplementary Research, p. 16](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf).
- **"Public and large-scale blockchain platforms have scarcely been tested to date… No existing public blockchain platform could support this amount of user activity today. However, permissioned or hybrid blockchain networks can potentially address many scalability concerns (although not necessarily security concerns)."** — [ibid., p. 16](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf)
- **"National laws and regulations may need to fully embrace the legal power of smart contracts if blockchain-stored information is to possess weight under the law."** Under-informed regulation may trigger negative externalities, and some unintended consequences **"might not manifest until the technology is deployed at scale."** — [ibid., p. 16](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf)

**Non-discrimination in means of communication (a specific EU legal blocker)**
- Directive 2014/24 Art. 22 requires means of communication to be **"generally available and interoperable with the ICT products in general use and shall not restrict economic operators' access to the procurement procedure."** Since blockchain is not widely used by authorities or operators, **"availability and equal access to the technology of blockchain is an important obstacle."** The remedy proposed: the state must provide the smart-contract infrastructure centrally and make it downloadable/accessible — **"private operators should not be expected to provide their own infrastructure"** — [TRAS 66E (2022), pp. 105-106](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

**The dissenting view**
- An MDPI study argues the opposite on discretion: **"by automating bid verification, contract management, and payment approvals, blockchain minimizes human discretion, which remains a key driver of corruption"** (in the Ghanaian context) — [MDPI Systems 13(4) 267](https://www.mdpi.com/2079-8954/13/4/267). This paper also cites **Ghana's World Bank-supported digitisation** as a case where international oversight offset local resistance, and **Nigeria's stalled e-procurement reforms** as a case where corrupt actors resisted adoption.
- A 2026 information-systems design paper presents **smart-contract escrow as a remedy for payment disputes**, arguing immutable ledgers settle "who changed what and when" by inspection rather than negotiation, while noting **most documented solutions favour private or consortium architectures** — [ScienceDirect S0306437926000372](https://sciencedirect.com/science/article/pii/S0306437926000372).

### Inferences
- The critics and the advocates are arguing past each other on discretion. Advocates treat discretion as the corruption vector to be eliminated; critics treat it as the legally mandated exercise of judgement on qualitative criteria that cannot be formalised. Both are right about different criteria — which implies a correct design **partitions** criteria into mechanically scorable (automate, commit on-chain) and judgement-based (record the reasoning and the reviewer's identity on-chain, do not automate the score).
- The amendment problem and the error-correction problem are the same problem, and the answer both Telles and the WEF converge on is the same: **append-only revision with full timestamped history**, not immutability-as-prohibition. A design that blocks tender amendment outright is not more rigorous; it is less usable and will be worked around off-system.

### Gaps
- **Standstill period and debriefing are essentially absent from the blockchain procurement literature.** I found no source analysing how an on-chain award interacts with the mandatory standstill (Remedies Directive 89/665/EEC as amended, Art. 2a) or with the duty to give reasons to unsuccessful bidders. The debriefing sources I found are conventional procurement practice, not blockchain: debriefing information can be withheld in some cases and whether a decision was correctly made is a matter for the authority's discretion — [Bevan Brittan](http://www.bevanbrittan.com/insights/articles/2009/practicaltipsoneffectivedebriefing/); on remedies for defective debriefings, GAO treats agency miscommunication during a debriefing as procedural and without effect on the award, so a disappointed offeror may only recover protest costs — [Jackson Kelly](https://www.jacksonkelly.com/government-contracts-monitor/defective-debriefings-wheres-the-remedy/). **This is a real hole in the literature, and worth flagging as such rather than papering over.**
- No source found analyses **contract variation / change orders** on-chain in any empirical setting. It appears only as a listed open problem.

---

## Q6. How is bid non-revelation penalised in real sealed-bid systems, versus deposit forfeiture?

### Takeaway
Deposit forfeiture is the standard on-chain penalty and is explicitly treated in the literature as a partial fix. In conventional procurement the analogue is the bid bond / tender security, but the closer analogue to non-revelation is **disqualification plus administrative consequences** — and importantly, in conventional sealed-bid procurement the non-revelation problem does not arise at all, because the authority (not the bidder) opens the bids.

### Cited Findings
- On-chain penalty: **forfeiture of the committed deposit**, sized so that a non-revealer pays at least a set amount per auction ("No Free Bid Withdrawal") — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- Alternative penalties in the design space: **extending the reveal window**, or **letting a trustee open unrevealed bids** — [The Sealed Envelope, Cryptographically Considered](https://singulargrit.substack.com/p/the-sealed-envelope-cryptographically). *(Substack commentary; useful taxonomy, low authority.)*
- **Time-lock-based penalties and reconstruction-based approaches** are the other families Riggs cites — [Riggs, ePrint 2023/1336](https://eprint.iacr.org/2023/1336.pdf) via [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- **ZeroAuction removes the deposit entirely** by deferring execution of encrypted transactions to a consensus-level timeout, so bidders interact only once and there is no reveal step to skip — [ZeroAuction, WTSC 2024](https://fc24.ifca.ai/wtsc/WTSC24_3.pdf).
- In Colombia's design, the equivalent guarantee is a **hard deadline enforced by the system rather than a penalty**: "No proposal will be submitted after the closing of the bidding process, and this term may not be modified or altered after its expiration by any of the parties involved in the process" — [CMS Law](https://cms.law/en/col/publication/implementation-of-blockchain-in-public-procurement-to-reduce-corruption-risk) via [Sava & Dragoș (2022), p. 104](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

### Inferences
- The decisive design observation for a procurement app: **conventional sealed-bid procurement has no reveal phase.** The bidder submits an encrypted or sealed bid once; the authority opens all bids at the deadline. Non-revelation is an artefact that commit-reveal *introduces*, not a problem it solves. Designs in the second family — time-lock, threshold decryption, delayed execution (ZeroAuction) — are structurally closer to real procurement practice precisely because opening does not require the bidder's cooperation.
- Deposit forfeiture maps imperfectly onto procurement's existing instruments. A bid bond secures against withdrawal of a *revealed* bid or failure to sign the contract; it is typically a percentage of contract value and is held by the authority, not burned. An on-chain deposit sized to deter withholding must be large enough to exceed the option value of withholding, and a public deposit of that size **leaks the bid's order of magnitude** — [sealed-fe notes](https://github.com/meerpasha59-bit/sealed-fe). So the deposit mechanism is in direct tension with the sealed-bid property it is protecting.

### Gaps
- I found **no empirical data** on non-revelation rates, nor any documented case of a deployed public procurement system forfeiting a bidder's deposit for non-revelation. The mechanism is entirely theoretical in the procurement context.
- I found no source comparing on-chain deposit forfeiture with statutory bid-bond regimes. This comparison appears not to have been written.

---

## Q7. What does the academic literature identify as unsolved in electronic sealed-bid auctions?

### Takeaway
Unsolved, per the literature's own accounting: simultaneous release of bids; hiding that survives committee compromise; censorship resistance at block-proposer granularity; and eliminating the trusted party without introducing either a deposit or a time-lock work parameter. Collusion detection is treated as out of scope by the protocol literature entirely.

### Cited Findings
- **Every prior protocol surveyed fails Simultaneous Release and anti-proposer-exclusion, and achieves Hiding only partially** — [arXiv:2606.14939, Table 2](https://arxiv.org/html/2606.14939).
- **Cross-slot censorship** remains open: MCP removes the single-proposer monopoly but **"lacks APE and is limited to single-slot auctions"** — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- **Losing-bidder inclusion fees** are a recurring unsolved cost: losing bidders pay gas to be included and get nothing — [arXiv:2606.14939](https://arxiv.org/html/2606.14939).
- **Committee collusion exposes all bids** under threshold decryption — [arXiv:2606.14939, §7](https://arxiv.org/html/2606.14939).
- **Oracle single-point-of-failure and oracle commission fees** are named unsolved problems in the blockchain-auction survey — [arXiv:2110.12534](https://arxiv.org/pdf/2110.12534).
- **Collusion is handled by analytics, not cryptography.** The only working collusion detection in the record is DOZORRO's ML risk scoring over ProZorro's open data, which flags **suspected participant collusion** among its top detection categories — [TI Ukraine](https://ti-ukraine.org/en/news/dozorro-artificial-intelligence-to-find-violations-in-prozorro-how-it-works/). No sealed-bid protocol in the cryptographic literature claims to prevent bidder-ring collusion.
- Sava & Dragoș flag an unresolved research agenda: whether applying smart contracts to **dynamic purchasing systems, electronic auctions, electronic catalogues and centralised procurement** (Directive 2014/24, Title II Ch. II) **"would bring advantages compared to the current procedures, which are also in majority of countries pretty much digitalized"** — and state that "the existing literature confines itself in discussing the matter only theoretically, so we could not find yet proof for such a conclusion" — [TRAS 66E (2022), pp. 104-105](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- They also flag **verification of selection/qualification/exclusion criteria as better suited to AI than blockchain**, and pose as open the question of **"how much procurement procedures can be automatized by software and how much is essential human intervention and thus should remain a task for humans"** — [TRAS 66E (2022), p. 109](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

### Inferences
- Sealed-bidding cryptography protects against the *auctioneer* and against *front-running bidders*. It does nothing against a **bidder ring**, which is the dominant real-world procurement integrity failure, and nothing against a **corrupt specification** written to fit one supplier — which is upstream of bidding entirely. A sealed-bid blockchain application that claims anti-corruption benefits should be explicit that it addresses bid-opening integrity, not collusion or specification capture.
- The protocol literature's success metrics (hiding, simultaneous release, APE, no free withdrawal) do not include any procurement-legal property — no auditability-under-subpoena, no reviewability, no non-discrimination. The two literatures have not met.

### Gaps
- I did not locate a dedicated survey of *unsolved problems in electronic sealed-bid auctions* framed as such; the gap list above is assembled from the related-work and comparison sections of individual protocol papers, which is a weaker evidentiary basis.

---

## Q8. Where blockchain procurement has succeeded, what specifically did it improve?

### Takeaway
The defensible claims are narrow: tamper-evident timestamping of bid submission, an append-only audit trail of procedural actions, and automated payment release on verified delivery. Every broader claim in the record is either self-reported by the implementing agency or attributable to digitisation rather than the ledger.

### Cited Findings
- WEF's positive finding: blockchain presents valuable qualities **"particularly related to tamper-evidence and publicly available permanent databases and record-keeping, that could enhance transparency, accountability and citizen engagement"** — [WEF Supplementary Research, p. 16](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf). Note the conditional "could."
- Aragon's actual achievement, per Telles: **timestamping the delivery of bids** — [SSRN 4293311](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4293311).
- Colombia's achievement, per the project's own description: record keeping, real-time auditability, automation through smart contracts, and enhanced citizen engagement — [WEF report 2020](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report.pdf) via [Sava & Dragoș (2022), p. 104](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Peru's claimed gains: **duration down to 6.6 days minimum; 70.8 bids per purchase vs 3 under the classic procedure; S/711m saved** — [Perú Compras notice, Dec 2019](https://www.gob.pe/institucion/perucompras/noticias) via [Sava & Dragoș (2022), p. 104](https://rtsa.ro/tras/index.php/tras/article/download/698/693). **Self-reported; the counterfactual is paper procurement, not modern e-procurement.**
- Execution-phase benefits identified in the literature: smart contracts could **"execute payments automatically after the provision of the works, services or supplies is confirmed in the system"**; store **delivery verifications**; provide **independent timestamps** for dates; support **digital signatures**; and make the whole procedure traceable and auditable. Uses are foreseen especially in **framework agreements and dynamic purchasing systems**, "due to their special characteristics: multiple mini-contracts and the continuous procurement" — [TRAS 66E (2022), pp. 106-107](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Sava & Dragoș's own deflation of the document-handling claim: **"it is easy to validate and to verify documents stored in a smart contract… Nevertheless, any digital and secure form of storage could insure the traceability and accessibility of documents."** — [TRAS 66E (2022), p. 106](https://rtsa.ro/tras/index.php/tras/article/download/698/693)
- Blockchain can enhance **transparency and traceability of the procurement supply chain**, which matters for corruption and for **monitoring sustainability and social issues in contract execution, notably sub-contracting** — [TRAS 66E (2022), p. 108](https://rtsa.ro/tras/index.php/tras/article/download/698/693), citing Bienhaus and Haddud (2018).
- Immutable ledgers can settle **"who changed what and when" by inspection rather than negotiation** — [ScienceDirect S0306437926000372](https://sciencedirect.com/science/article/pii/S0306437926000372).
- The strongest success story in the broader field is **not blockchain**: ProZorro's open-source, open-data model, whose benefits the EBRD attributes to openness rather than distributed ledger — [EBRD LiT 2025](https://www.ebrd.com/content/dam/ebrd_dxp/assets/pdfs/legal-transition/Law%20in%20Transition%20journal/LiTJ%202025/ebrd-lit25-the-impact-of-the-prozorro-procurement-system-on-the-ukrainian-economy.pdf).

### Inferences
- The clearest genuinely blockchain-specific win is **a dispute-resistant record of *when* something was submitted and that it has not changed** — valuable precisely at the moment of bid-opening, where "the authority changed/leaked/late-accepted a bid" allegations arise. That is a narrow but real benefit and is exactly what Aragon built and what Colombia's objectives (1) and (2) describe.
- Sub-contracting and supply-chain traceability during execution is the under-exploited area: it is the one procurement step where the parties are genuinely multiple and mutually distrusting, which is the condition under which a shared ledger beats a shared database.

### Gaps
- No study isolates blockchain's marginal contribution over a well-run centralised e-procurement system. Both Sava & Dragoș and Sanchez-Graells state explicitly that this evidence does not exist.

---

## Q9. What procurement process steps are commonly absent from these systems compared with mature eProcurement suites?

### Takeaway
Measured against the e-Procurement Golden Book of Good Practice baseline, the blockchain systems in the record cover notice publication, bid submission, bid opening and (partly) mechanical evaluation — and omit nearly everything around and after those: clarification Q&A, tender amendment, qualitative evaluation with recorded reasoning, negotiation and competitive dialogue, award notification, standstill, debriefing, review/remedies, contract signature workflow, variation and change orders, suspension and termination, and the dispute path.

### Cited Findings

**The comparison baseline**
- Developed-country e-procurement systems are designed against the **'e-Procurement Golden Book of Good Practice'** and "fulfill all or most of the criteria put forward there of an effective electronic procurement system" — [PwC (2013), e-Procurement Golden Book of Good Practice](https://ec.europa.eu/), cited in [TRAS 66E (2022), p. 105](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- Romania's SEAP already provides **non-alteration of bids, traceability and automatic evaluation of price** — the three things Colombia's blockchain system provided — [TRAS 66E (2022), p. 105](https://rtsa.ro/tras/index.php/tras/article/download/698/693).

**Steps documented as absent or unhandled**
- **Clarification and tender amendment**: blocked outright by the typical immutability rule; any clarification forces a new tender — [Telles.eu](https://www.telles.eu/some-comments-on-fair-and-transparent-blockchain-based-tendering-framework-paper/). Colombia's design allows modification only "through a separate entry" — [CMS Law](https://cms.law/en/col/publication/implementation-of-blockchain-in-public-procurement-to-reduce-corruption-risk).
- **Qualitative evaluation**: Art. 67(2) quality/technical/aesthetic/accessibility/social/environmental/innovation criteria are **"more difficult to verify using a mathematically verifiable formula"**; Colombia's design concedes that scoring "will be carried out automatically by the system **or manually**" — [TRAS 66E (2022), p. 104](https://rtsa.ro/tras/index.php/tras/article/download/698/693); [CMS Law](https://cms.law/en/col/publication/implementation-of-blockchain-in-public-procurement-to-reduce-corruption-risk).
- **Negotiation and competitive dialogue**: only usable **after** negotiation results are known; the negotiation itself is off-system — [TRAS 66E (2022), p. 103](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- **Exclusion-ground and selection verification**: currently self-declared via ESPD and verified a posteriori; automation requires real-time access to original documents, which is unbuilt — [TRAS 66E (2022), pp. 103-104](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- **Suspension, ineffectiveness, challenge and court/review-body oversight**: explicitly posed as open questions with no implementation — [TRAS 66E (2022), p. 107](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- **Contract modification, force majeure, dispute resolution, administrative discretion**: listed as contingencies full automation cannot address — [ResearchGate 397748069](https://www.researchgate.net/publication/397748069_Blockchain_and_Smart_Public_Procurement_Contracts_A_Comparative_Legal_Analysis_of_Digital_Transformation_in_the_Public_Sector).
- **Error correction**: "many of the blockchain applications above would need to establish a system for error correction and input adjustment" — i.e. it does not exist yet — [WEF Supplementary Research, p. 16](https://www3.weforum.org/docs/WEF_Blockchain_Government_Transparency_Report_Supplementary%20Research.pdf).
- **Payment integration**: automated execution presumes access to the authority's payment system, with the ledger "being the only verification possible" — flagged as a problem, not a solved step — [TRAS 66E (2022), p. 107](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- **Accessibility / non-discriminatory access** (a Golden Book and Art. 22 requirement): blockchain is "not currently largely used neither by public authorities, nor by all economic operators," so non-discriminatory availability is "more complicated to visualize" — [TRAS 66E (2022), pp. 105-106](https://rtsa.ro/tras/index.php/tras/article/download/698/693).
- **Data protection compliance**: named as an added cost burden that blockchain designs do not resolve — [Sanchez-Graells](https://legalresearch.blogs.bris.ac.uk/2019/12/a-governance-revolution-or-costly-distraction-reassessing-the-promises-of-blockchain-for-public-procurement-governance/).
- **Capability and training**: contracting authorities "would need to gather new knowledge on smart contracts and their peculiarities"; review bodies and courts need specialisation — [TRAS 66E (2022), pp. 107](https://rtsa.ro/tras/index.php/tras/article/download/698/693). Compare the IEG finding that **qualified procurement staff are scarce in client countries** — [World Bank IEG, Making Procurement Work Better](https://ieg.worldbankgroup.org/evaluations/making-procurement-work-better/chapter-1-introduction).
- **Post-award supplier feedback / performance**: Telles proposes a feedback system for contract outcomes as his own addition, indicating it is absent from the frameworks he reviews — [Telles.eu](https://www.telles.eu/some-comments-on-fair-and-transparent-blockchain-based-tendering-framework-paper/).

### Inferences
- The omissions are not random. Blockchain systems cover the steps that are **adversarial and record-shaped** (submit, seal, open, timestamp) and omit the steps that are **dialogic, discretionary or remedial** (clarify, negotiate, score on quality, debrief, challenge, vary, terminate). That is a coherent boundary, and a defensible product scope — but it means such a system is a *bid integrity layer*, not an e-procurement suite, and any claim to replace one is unsupported by the record.
- The highest-value omissions to close, ranked by how often the literature flags them: (1) tender amendment / clarification with append-only revision history; (2) a recorded-reasoning path for qualitative evaluation rather than forcing formulaic scoring; (3) standstill and award-notification mechanics; (4) a lawful disclosure path for audit and review bodies; (5) variation / change-order handling during execution.
- The **standstill and debriefing gap is a literature gap as well as a product gap** — nobody has written about it in a blockchain context. For a system that publishes award decisions, this is the step most likely to break legal compliance in an EU or UK deployment, because publication before or during standstill, and immutable publication of award reasons, both cut against the remedies regime.

### Gaps
- The e-Procurement Golden Book itself (PwC 2013) was not retrieved; its criteria list is cited at second hand via Sava & Dragoș. A direct read would give a cleaner checklist to audit a system against.
- No source provides a feature-by-feature comparison matrix of a blockchain procurement system against a mature eProcurement suite. The absence list above is assembled from scattered critiques, not from a single comparative study.
