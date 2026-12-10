import type mysql from "mysql2/promise";

type Conn = mysql.Connection;

/**
 * Apercu de l'effacement RGPD. L'effacement lui-meme est fait par model-command
 * (POST /user/:uuid/erasure), comme sur la plateforme support : une seule liste
 * de tables et un seul ordre de suppression pour les deux outils.
 * model-command recalcule ces motifs avant d'agir et refuse un mode qui ne colle pas.
 */
export const HOLD_LABELS: Record<string, string> = {
  payment: "Paiements non nuls (pieces comptables, 10 ans)",
  funded_activation_paid: "Frais d'activation Funded payes",
  back_to_funded_paid: "Back to Funded payes",
  boost_paid: "Boosts payes en argent",
  box_order_paid: "Mystery Boxes payees en argent",
  payout_sent: "Payouts approuves ou payes",
  commission_settled: "Commissions d'affiliation versees",
  referral_orders: "Commandes de filleuls passees avec son code",
  promo_used_by_others: "Ses codes promo utilises par d'autres clients",
};

export interface GdprHold {
  reason: string;
  count: number;
}

async function listTables(conn: Conn): Promise<Set<string>> {
  const [rows] = await conn.query(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`
  );
  return new Set((rows as { t: string }[]).map((r) => r.t));
}

async function count(conn: Conn, sql: string, params: unknown[]): Promise<number> {
  const [rows] = await conn.query(sql, params);
  return Number((rows as { n: number }[])[0].n);
}

export async function getGdprHolds(conn: Conn, userUuid: string): Promise<GdprHold[]> {
  const present = await listTables(conn);
  const ofUser = "UUID_TO_BIN(?)";
  const promosOfUser = `SELECT promo_uuid FROM promo WHERE user_uuid = ${ofUser}`;
  const checks: [reason: string, table: string, sql: string, params: unknown[]][] = [
    ["payment", "payment", `SELECT COUNT(*) AS n FROM payment WHERE price > 0 AND payment_uuid IN (SELECT payment_uuid FROM orders WHERE user_uuid = ${ofUser})`, [userUuid]],
    ["funded_activation_paid", "funded_activation", `SELECT COUNT(*) AS n FROM funded_activation WHERE user_uuid = ${ofUser} AND status = 'paid' AND amount > 0`, [userUuid]],
    ["back_to_funded_paid", "back_to_funded", `SELECT COUNT(*) AS n FROM back_to_funded WHERE user_uuid = ${ofUser} AND status = 'paid' AND amount > 0`, [userUuid]],
    ["boost_paid", "challenge_boost", `SELECT COUNT(*) AS n FROM challenge_boost WHERE user_uuid = ${ofUser} AND money_cents > 0`, [userUuid]],
    ["box_order_paid", "mystery_box_order", `SELECT COUNT(*) AS n FROM mystery_box_order WHERE user_uuid = ${ofUser} AND money_cents > 0 AND paid_at IS NOT NULL`, [userUuid]],
    ["payout_sent", "payout_request", `SELECT COUNT(*) AS n FROM payout_request WHERE user_uuid = ${ofUser} AND status IN ('approved', 'paid')`, [userUuid]],
    ["commission_settled", "affiliation_settlement", `SELECT COUNT(*) AS n FROM affiliation_settlement WHERE owner_uuid = ${ofUser}`, [userUuid]],
    [
      "referral_orders",
      "orders",
      `SELECT COUNT(*) AS n FROM orders WHERE user_uuid <> ${ofUser} AND affiliation_code_uuid IN (SELECT affiliation_code_uuid FROM affiliation_code WHERE owner_uuid = ${ofUser})`,
      [userUuid, userUuid],
    ],
    [
      "promo_used_by_others",
      "orders",
      `SELECT COUNT(*) AS n FROM orders WHERE user_uuid <> ${ofUser} AND (promo_uuid IN (${promosOfUser}) OR code_promo_uuid IN (${promosOfUser}))`,
      [userUuid, userUuid, userUuid],
    ],
    ["promo_used_by_others", "used_promo", `SELECT COUNT(*) AS n FROM used_promo WHERE user_uuid <> ${ofUser} AND promo_uuid IN (${promosOfUser})`, [userUuid, userUuid]],
    ["promo_used_by_others", "mystery_box_order", `SELECT COUNT(*) AS n FROM mystery_box_order WHERE user_uuid <> ${ofUser} AND promo_uuid IN (${promosOfUser})`, [userUuid, userUuid]],
    ["promo_used_by_others", "level_reward", `SELECT COUNT(*) AS n FROM level_reward WHERE user_uuid <> ${ofUser} AND promo_uuid IN (${promosOfUser})`, [userUuid, userUuid]],
  ];
  const counts = new Map<string, number>();
  for (const [reason, table, sql, params] of checks) {
    if (!present.has(table)) continue;
    const n = await count(conn, sql, params);
    if (n > 0) counts.set(reason, (counts.get(reason) ?? 0) + n);
  }
  return [...counts].map(([reason, n]) => ({ reason, count: n }));
}

/** Ce que le client possede, par famille ; model-command liste ensuite chaque table touchee. */
export async function getGdprInventory(conn: Conn, userUuid: string): Promise<[label: string, count: number][]> {
  const present = await listTables(conn);
  const lines: [label: string, table: string, sql: string][] = [
    ["Commandes", "orders", `SELECT COUNT(*) AS n FROM orders WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Comptes de trading", "trading_account", `SELECT COUNT(*) AS n FROM trading_account WHERE order_uuid IN (SELECT order_uuid FROM orders WHERE user_uuid = UUID_TO_BIN(?))`],
    ["Payouts", "payout_request", `SELECT COUNT(*) AS n FROM payout_request WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Mouvements XP", "xp_transaction", `SELECT COUNT(*) AS n FROM xp_transaction WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Mouvements WeGetCoins", "wegetcoin_transaction", `SELECT COUNT(*) AS n FROM wegetcoin_transaction WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Mystery Boxes", "mystery_box", `SELECT COUNT(*) AS n FROM mystery_box WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Bons de boost", "boost_voucher", `SELECT COUNT(*) AS n FROM boost_voucher WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Certificats", "certificate", `SELECT COUNT(*) AS n FROM certificate WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Boosts", "challenge_boost", `SELECT COUNT(*) AS n FROM challenge_boost WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Codes promo a son nom", "promo", `SELECT COUNT(*) AS n FROM promo WHERE user_uuid = UUID_TO_BIN(?)`],
    ["Codes d'affiliation", "affiliation_code", `SELECT COUNT(*) AS n FROM affiliation_code WHERE owner_uuid = UUID_TO_BIN(?)`],
    ["Livraisons Futures", "futures_order_delivery", `SELECT COUNT(*) AS n FROM futures_order_delivery WHERE user_uuid = UUID_TO_BIN(?)`],
  ];
  const inventory: [string, number][] = [];
  for (const [label, table, sql] of lines) {
    if (!present.has(table)) continue;
    const n = await count(conn, sql, [userUuid]);
    if (n > 0) inventory.push([label, n]);
  }
  return inventory;
}
