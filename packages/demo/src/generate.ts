/**
 * The demo company: Juniper Coffee Roasters, a fictional roaster with four cafés and an
 * online shop. Deterministic: the same seed and as-of date always give the same data.
 *
 * Every name here is made up. Planted problems are listed in README.md and returned in
 * `planted` so tests can check that reconciliation finds exactly them.
 */

import {
  addBusinessDays,
  addDays,
  addMonths,
  dayOfWeek,
  daysBetween,
  isBusinessDay,
  roundHalfAwayFromZero,
  type IsoDate,
} from "@tally/shared";

export interface DemoOptions {
  seed?: number;
  asOf: IsoDate; // the last day of history is the day before
  months?: number;
  cardPurchasesPerDay?: number;
}

export interface DemoAccount {
  key: string;
  name: string;
  mask: string;
  type: "checking" | "credit";
  currency: "USD";
}

export interface DemoCategory {
  key: string;
  name: string;
  kind: "income" | "expense" | "transfer";
}

export interface DemoTransaction {
  key: string;
  accountKey: string;
  postedDate: IsoDate;
  amountCents: number; // + in, - out
  description: string;
  merchantName: string | null;
  categoryKey: string | null;
}

export interface DemoPayout {
  key: string;
  amountCents: number;
  currency: "USD";
  createdDate: IsoDate;
  arrivalDate: IsoDate;
  status: "paid" | "in_transit" | "failed";
}

export interface DemoBalanceTxn {
  key: string;
  payoutKey: string | null; // null: not yet paid out
  type: string;
  reportingCategory: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  createdDate: IsoDate;
  description: string;
}

export interface Planted {
  missingDepositPayout: string;
  mismatchPayout: string;
  mismatchDifferenceCents: number;
  failedPayout: string;
  unexpectedDeposit: string;
  brokenPayout: string;
  brokenDifferenceCents: number;
  priceIncreases: { merchant: string; fromCents: number; toCents: number }[];
  duplicateCharge: { merchant: string; transactionKey: string };
}

export interface DemoData {
  companyName: string;
  asOf: IsoDate;
  accounts: DemoAccount[];
  categories: DemoCategory[];
  transactions: DemoTransaction[];
  payouts: DemoPayout[];
  balanceTxns: DemoBalanceTxn[];
  planted: Planted;
}

/** mulberry32: small, fast, deterministic. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const CATEGORIES: DemoCategory[] = [
  { key: "online_sales", name: "Online sales", kind: "income" },
  { key: "cafe_sales", name: "Café sales", kind: "income" },
  { key: "payroll", name: "Payroll", kind: "expense" },
  { key: "payroll_tax", name: "Payroll taxes", kind: "expense" },
  { key: "rent", name: "Rent", kind: "expense" },
  { key: "green_coffee", name: "Green coffee", kind: "expense" },
  { key: "dairy", name: "Dairy", kind: "expense" },
  { key: "bakery", name: "Bakery", kind: "expense" },
  { key: "supplies", name: "Supplies", kind: "expense" },
  { key: "utilities", name: "Utilities", kind: "expense" },
  { key: "software", name: "Software", kind: "expense" },
  { key: "equipment", name: "Equipment & service", kind: "expense" },
  { key: "shipping", name: "Shipping", kind: "expense" },
  { key: "travel", name: "Travel & fuel", kind: "expense" },
  { key: "meals", name: "Meals", kind: "expense" },
  { key: "bank_fees", name: "Bank fees", kind: "expense" },
  { key: "card_payment", name: "Card payment", kind: "transfer" },
];

const ACCOUNTS: DemoAccount[] = [
  { key: "checking", name: "Operating checking", mask: "4021", type: "checking", currency: "USD" },
  { key: "card", name: "Team card", mask: "8817", type: "credit", currency: "USD" },
];

// Card purchases: [description, merchant, category, min cents, max cents, weight]
const CARD_MERCHANTS: [string, string, string, number, number, number][] = [
  ["HARBOR RESTAURANT SUPPLY", "Harbor Restaurant Supply", "supplies", 800, 12_550, 8],
  ["CORNER MARKET", "Corner Market", "supplies", 150, 2_150, 14],
  ["BLUEBIRD BAKERY WHOLESALE", "Bluebird Bakery Wholesale", "bakery", 1_500, 8_600, 6],
  ["OCEAN ICE & WATER", "Ocean Ice & Water", "supplies", 400, 2_950, 4],
  ["MISSION HARDWARE", "Mission Hardware", "equipment", 200, 7_250, 4],
  ["PARCELPATH SHIPPING", "ParcelPath", "shipping", 300, 4_600, 10],
  ["FUEL STOP", "Fuel Stop", "travel", 800, 3_150, 6],
  ["CITYLINE PARKING", "Cityline Parking", "travel", 150, 1_050, 5],
  ["COPY & PRINT SHOP", "Copy & Print Shop", "supplies", 250, 3_950, 2],
  ["NOODLE HOUSE", "Noodle House", "meals", 450, 3_250, 4],
  ["TAQUERIA LUNA", "Taqueria Luna", "meals", 300, 2_100, 4],
  ["GREENLEAF PACKAGING", "Greenleaf Packaging", "shipping", 1_650, 19_800, 3],
  ["CLEANWAVE JANITORIAL SUPPLY", "Cleanwave", "supplies", 600, 4_950, 3],
];

const CARD_WEIGHT = CARD_MERCHANTS.reduce((s, m) => s + m[5], 0);

export function generateDemo(opts: DemoOptions): DemoData {
  const rand = rng(opts.seed ?? 20261201);
  const months = opts.months ?? 18;
  const perDay = opts.cardPurchasesPerDay ?? 90;
  const asOf = opts.asOf;
  const start = addMonths(asOf, -months);
  const end = addDays(asOf, -1);

  const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const alnum = (n: number) =>
    Array.from({ length: n }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(rand() * 32)]).join("");

  const transactions: DemoTransaction[] = [];
  const balanceTxns: DemoBalanceTxn[] = [];
  const payouts: DemoPayout[] = [];
  let txnSeq = 0;
  let btSeq = 0;
  const bank = (
    accountKey: string,
    postedDate: IsoDate,
    amountCents: number,
    description: string,
    merchantName: string | null,
    categoryKey: string | null,
  ): DemoTransaction => {
    const t = {
      key: `bank_${String(++txnSeq).padStart(6, "0")}`,
      accountKey,
      postedDate,
      amountCents,
      description,
      merchantName,
      categoryKey,
    };
    transactions.push(t);
    return t;
  };
  const bt = (b: Omit<DemoBalanceTxn, "key" | "payoutKey">): DemoBalanceTxn => {
    const row = { key: `txn_demo_${String(++btSeq).padStart(6, "0")}`, payoutKey: null, ...b };
    balanceTxns.push(row);
    return row;
  };
  // Leave roughly 30% of card purchases uncategorized, for the bulk-categorize demo.
  const maybe = (category: string) => (rand() < 0.3 ? null : category);

  // Fixed-price subscriptions: [description, merchant, day of month, cents, change: [monthsBeforeAsOf, newCents]]
  const subscriptions: [string, string, number, number, [number, number] | null, string][] = [
    ["BREWLOG POS SUBSCRIPTION", "Brewlog", 5, 8_900, [4, 9_900], "software"],
    ["STACKCRATE STORAGE", "Stackcrate", 12, 1_500, [2, 1_800], "software"],
    ["COLUMNAR BOOKS", "Columnar Books", 18, 6_000, null, "software"],
    ["STEAMLINE ESPRESSO SERVICE", "Steamline Espresso", 22, 4_500, null, "equipment"],
  ];
  const priceIncreases: Planted["priceIncreases"] = subscriptions
    .filter((s) => s[4])
    .map((s) => ({ merchant: s[1], fromCents: s[3], toCents: s[4]![1] }));
  let duplicate: Planted["duplicateCharge"] | null = null;
  const duplicateMonth = addMonths(asOf, -3).slice(0, 7);

  const unswept: DemoBalanceTxn[] = [];
  const refundsDue = new Map<IsoDate, DemoBalanceTxn[]>();
  let payoutSeq = 0;
  let pendingFailure: DemoBalanceTxn | null = null;

  for (let d = start; d <= end; d = addDays(d, 1)) {
    const dow = dayOfWeek(d);
    const weekend = dow === 0 || dow === 6;
    const dom = Number(d.slice(8, 10));

    // --- Stripe: online orders, refunds, the occasional dispute ---
    const orders = int(weekend ? 18 : 10, weekend ? 34 : 24);
    for (let i = 0; i < orders; i++) {
      const bags = int(1, 3);
      let amount = 695; // shipping
      for (let b = 0; b < bags; b++) amount += pick([1_899, 2_299, 2_599, 3_499]);
      const fee = roundHalfAwayFromZero(amount * 29, 1_000) + 30;
      const ch = bt({
        type: "charge",
        reportingCategory: "charge",
        amountCents: amount,
        feeCents: fee,
        netCents: amount - fee,
        createdDate: d,
        description: `Order #${10_000 + btSeq}`,
      });
      unswept.push(ch);
      if (rand() < 0.02) {
        const when = addDays(d, int(1, 10));
        const list = refundsDue.get(when) ?? [];
        list.push(ch);
        refundsDue.set(when, list);
      }
      if (rand() < 0.0008) {
        const disputeDate = addDays(d, int(5, 20));
        unswept.push(
          bt({
            type: "adjustment",
            reportingCategory: "dispute",
            amountCents: -amount,
            feeCents: 1_500,
            netCents: -amount - 1_500,
            createdDate: disputeDate <= end ? disputeDate : d,
            description: `Dispute for ${ch.description}`,
          }),
        );
      }
    }
    for (const ch of refundsDue.get(d) ?? []) {
      unswept.push(
        bt({
          type: "refund",
          reportingCategory: "refund",
          amountCents: -ch.amountCents,
          feeCents: 0,
          netCents: -ch.amountCents,
          createdDate: d,
          description: `Refund for ${ch.description}`,
        }),
      );
    }

    // --- Stripe: a daily automatic payout on business days, sweeping funds from 2 business days ago ---
    if (isBusinessDay(d)) {
      const cutoff = addBusinessDays(d, -2);
      const swept = unswept.filter((t) => t.createdDate <= cutoff);
      if (pendingFailure) swept.push(pendingFailure);
      const amount = swept.reduce((s, t) => s + t.netCents, 0);
      if (swept.length && amount > 0) {
        const p: DemoPayout = {
          key: `po_demo_${String(++payoutSeq).padStart(4, "0")}`,
          amountCents: amount,
          currency: "USD",
          createdDate: d,
          arrivalDate: addBusinessDays(d, 1),
          status: addBusinessDays(d, 1) >= asOf ? "in_transit" : "paid",
        };
        payouts.push(p);
        for (const t of swept) t.payoutKey = p.key;
        for (let i = unswept.length - 1; i >= 0; i--) if (unswept[i]!.payoutKey) unswept.splice(i, 1);
        pendingFailure = null;
      }
    }

    // --- Café card sales settle the next business day, one deposit per café ---
    for (let cafe = 1; cafe <= 4; cafe++) {
      bank(
        "checking",
        addBusinessDays(d, 1),
        int(weekend ? 140_000 : 90_000, weekend ? 260_000 : 180_000),
        `TILLPOINT DEPOSIT CAFE ${cafe}`,
        "TillPoint",
        "cafe_sales",
      );
    }

    // --- Team card purchases ---
    const count = Math.max(0, perDay + int(-12, 12) - (weekend ? 20 : 0));
    for (let i = 0; i < count; i++) {
      let r = rand() * CARD_WEIGHT;
      let m = CARD_MERCHANTS[0]!;
      for (const cand of CARD_MERCHANTS) {
        r -= cand[5];
        if (r <= 0) {
          m = cand;
          break;
        }
      }
      const store = m[1] === "Fuel Stop" || m[1] === "Corner Market" ? ` #${int(100, 999)}` : "";
      bank("card", d, -int(m[3], m[4]), `${m[0]}${store}`, m[1], maybe(m[2]));
    }

    // --- Scheduled bills ---
    if (dow === 2)
      bank("checking", d, -int(520_000, 760_000), "ALTURA GREEN COFFEE CO", "Altura Green Coffee", "green_coffee");
    if (dow === 1) bank("card", d, -int(62_000, 88_000), "VALLEY CREAMERY", "Valley Creamery", "dairy");
    if (dow === 5 && Math.floor(daysBetween(start, d) / 7) % 2 === 0) {
      bank("checking", d, -int(2_550_000, 2_830_000), "PAYSHEAF PAYROLL", "Paysheaf", "payroll");
      bank("checking", d, -int(545_000, 610_000), "PAYSHEAF TAX IMPOUND", "Paysheaf", "payroll_tax");
    }
    if (dom === 1) {
      for (const [desc, cents] of [
        ["RENT 2101 MISSION ST LLC", 580_000],
        ["RENT HAYES VALLEY PROPERTIES", 460_000],
        ["RENT OCEAN AVE HOLDINGS", 340_000],
        ["RENT NOE COMMONS", 410_000],
        ["RENT DOGPATCH ROASTERY BLDG", 750_000],
      ] as const) {
        bank("checking", isBusinessDay(d) ? d : addBusinessDays(d, 0), -cents, desc, null, "rent");
      }
      bank("checking", d, -1_500, "MONTHLY SERVICE FEE", null, "bank_fees");
    }
    if (dom === 20)
      bank("checking", d, -int(360_000, 470_000), "BAYLINE POWER & LIGHT", "Bayline Power & Light", "utilities");
    if (dom === 15) {
      // Pay off last month's card purchases in full, as most small businesses do.
      const lastMonth = addMonths(d, -1).slice(0, 7);
      const owed = -transactions
        .filter((t) => t.accountKey === "card" && t.amountCents < 0 && t.postedDate.startsWith(lastMonth))
        .reduce((sum, t) => sum + t.amountCents, 0);
      if (owed > 0) {
        bank("checking", d, -owed, "TEAM CARD AUTOPAY", null, "card_payment");
        bank("card", d, owed, "PAYMENT RECEIVED - THANK YOU", null, "card_payment");
      }
    }
    for (const [desc, merchant, day, cents, change, cat] of subscriptions) {
      if (dom !== day) continue;
      const changed = change && d >= addMonths(asOf, -change[0]);
      bank("card", d, -(changed ? change[1] : cents), desc, merchant, cat);
      if (merchant === "Steamline Espresso" && d.slice(0, 7) === duplicateMonth && !duplicate) {
        const dup = bank("card", addDays(d, 1), -cents, desc, merchant, cat);
        duplicate = { merchant, transactionKey: dup.key };
      }
    }
    if (d.slice(5) === start.slice(5)) {
      bank("card", d, -29_900, "NAMECOVE DOMAINS ANNUAL", "Namecove", "software");
    }
  }

  // --- Stripe payouts land in the bank, with the planted problems ---
  const paid = payouts.filter((p) => p.status === "paid");
  const nth = (businessDaysAgo: number) => {
    const target = addBusinessDays(asOf, -businessDaysAgo);
    return paid.reduce((best, p) =>
      Math.abs(daysBetween(target, p.arrivalDate)) < Math.abs(daysBetween(target, best.arrivalDate)) ? p : best,
    );
  };
  const missing = nth(40);
  const mismatch = nth(25);
  const failed = nth(60);
  const broken = nth(15);
  const mismatchDifference = -1_240;

  failed.status = "failed";
  // Stripe returns a failed payout's funds to the balance, and the next payout carries them.
  const failure: DemoBalanceTxn = {
    key: `txn_demo_${String(++btSeq).padStart(6, "0")}`,
    payoutKey: null,
    type: "payout_failure",
    reportingCategory: "payout_reversal",
    amountCents: failed.amountCents,
    feeCents: 0,
    netCents: failed.amountCents,
    createdDate: addBusinessDays(failed.arrivalDate, 1),
    description: `Returned payout ${failed.key}`,
  };
  const carrier = payouts.find((p) => p.createdDate > failure.createdDate && p.key !== failed.key);
  if (carrier) {
    failure.payoutKey = carrier.key;
    carrier.amountCents += failure.netCents;
    balanceTxns.push(failure);
  }

  for (const p of paid) {
    if (p === missing || p.status === "failed") continue;
    const late = rand() < 0.2 && addBusinessDays(p.arrivalDate, 1) < asOf;
    const posted = late ? addBusinessDays(p.arrivalDate, 1) : p.arrivalDate;
    const amount = p === mismatch ? p.amountCents + mismatchDifference : p.amountCents;
    bank("checking", posted, amount, `STRIPE TRANSFER ST-${alnum(10)}`, "Stripe", "online_sales");
  }

  // A deposit from an old Stripe account that no payout here explains.
  const strayDate = addBusinessDays(asOf, -33);
  const stray = bank("checking", strayDate, 31_240, "STRIPE TRANSFER ST-LEGACY01", "Stripe", null);

  // A payout whose export is missing one balance transaction, so it doesn't add up.
  const brokenTxns = balanceTxns.filter((t) => t.payoutKey === broken.key && t.type === "charge");
  const dropped = brokenTxns[Math.floor(brokenTxns.length / 2)]!;
  balanceTxns.splice(balanceTxns.indexOf(dropped), 1);

  // Anything that would post on or after the as-of date hasn't happened yet.
  const posted = transactions.filter((t) => t.postedDate < asOf);
  posted.sort((a, b) => (a.postedDate < b.postedDate ? -1 : a.postedDate > b.postedDate ? 1 : a.key < b.key ? -1 : 1));

  return {
    companyName: "Juniper Coffee Roasters",
    asOf,
    accounts: ACCOUNTS,
    categories: CATEGORIES,
    transactions: posted,
    payouts,
    balanceTxns,
    planted: {
      missingDepositPayout: missing.key,
      mismatchPayout: mismatch.key,
      mismatchDifferenceCents: mismatchDifference,
      failedPayout: failed.key,
      unexpectedDeposit: stray.key,
      brokenPayout: broken.key,
      brokenDifferenceCents: -dropped.netCents,
      priceIncreases,
      duplicateCharge: duplicate ?? { merchant: "", transactionKey: "" },
    },
  };
}
