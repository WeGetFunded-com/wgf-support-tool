import type { Config, Environment } from "./config.js";
import { openModelCommandTunnel } from "./tunnel.js";

export type PayoutDecision = "approved" | "rejected";

/**
 * Approves or rejects a payout request through model-command, the write side
 * that owns the status flip.
 *
 * Writing `UPDATE payout_request` directly from here used to bypass the
 * tracking emitters living in model-command: payout_approved / payout_rejected
 * were never emitted live and only existed through the reconciliation cron.
 *
 * `validated_at` is the payout reset anchor and is stamped once by the
 * service (COALESCE): sending "now" on approval never moves an existing anchor.
 * `rejection_reason` is not persisted by the model (no column) — it only rides
 * the tracking event; the caller keeps it in admin_audit_log.
 */
export async function decidePayout(
  config: Config,
  env: Environment,
  payoutRequestUuid: string,
  status: PayoutDecision,
  rejectionReason?: string
): Promise<void> {
  const tunnel = await openModelCommandTunnel(config, env);

  try {
    const response = await fetch(
      `http://127.0.0.1:${tunnel.localPort}/payout_request/${payoutRequestUuid}/status`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status,
          validated_at: status === "approved" ? new Date().toISOString() : null,
          rejection_reason: rejectionReason ?? "",
        }),
        signal: AbortSignal.timeout(30_000),
      }
    );

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(
        `model-command a repondu ${response.status}${text ? ` : ${text.slice(0, 200)}` : ""}`
      );
    }
  } finally {
    tunnel.close();
  }
}

export type ErasureMode = "erase" | "anonymize";

export interface ErasureResult {
  mode: ErasureMode;
  tables: { table: string; action: string; rows: number }[];
  broker_logins: string[];
}

/** Refus metier de model-command (409) : le message est montre tel quel au support. */
export class ErasureRefused extends Error {}

const ERASURE_REFUSALS: Record<string, string> = {
  email_mismatch: "L'email ne correspond plus a ce client : relancez l'action.",
  erasure_mode_mismatch: "Les donnees a conserver ont change depuis l'apercu : relancez l'action.",
};

/**
 * Effacement RGPD par model-command, le meme que celui de la plateforme support.
 * L'email confirme la cible ; model-command ne l'ecrit jamais dans la trace.
 */
export async function eraseUser(
  config: Config,
  env: Environment,
  operator: string,
  userUuid: string,
  email: string,
  mode: ErasureMode
): Promise<ErasureResult> {
  const tunnel = await openModelCommandTunnel(config, env);
  try {
    const response = await fetch(`http://127.0.0.1:${tunnel.localPort}/user/${userUuid}/erasure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operator, environment: env, details: { source: "support-shell" }, mode, email }),
      // Des annees d'historique de trades : des centaines de milliers de lignes dans une transaction.
      signal: AbortSignal.timeout(120_000),
    });
    const body = (await response.json().catch(() => ({}))) as Partial<ErasureResult> & { error?: string; message?: string };
    if (!response.ok) {
      const refusal = body.error ? ERASURE_REFUSALS[body.error] : undefined;
      if (response.status === 409 && refusal) throw new ErasureRefused(refusal);
      throw new Error(`model-command a repondu ${response.status}${body.message ? ` : ${body.message.slice(0, 200)}` : ""}`);
    }
    return { mode, tables: body.tables ?? [], broker_logins: body.broker_logins ?? [] };
  } finally {
    tunnel.close();
  }
}
