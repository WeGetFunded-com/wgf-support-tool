import type { DatabaseSession } from "../db.js";
import * as gdprQ from "../queries/gdpr.queries.js";
import { eraseUser, ErasureRefused, type ErasureMode } from "../model-command-client.js";
import * as ui from "../ui.js";
import { searchUserPrompt, confirmProductionAction } from "../utils/prompts.js";
import { renderKeyValue, renderTable } from "../utils/table.js";

const ACTION_LABELS: Record<string, string> = {
  delete: "supprimees",
  anonymize: "anonymisees",
  detach_referral: "code parrain detache",
  detach_own_code: "code parrain detache",
};

/**
 * Suppression totale RGPD (art. 17 - droit a l'effacement), faite par model-command
 * comme sur la plateforme support : memes tables, meme ordre, meme trace d'audit.
 *
 * Le mode suit les motifs de conservation : effacement complet s'il n'y en a aucun,
 * sinon anonymisation (la ligne comptable survit, l'identite disparait), ce qui
 * satisfait l'art. 17. model-command refuse tout autre choix.
 */
export async function gdprErase(session: DatabaseSession): Promise<void> {
  const { connection: conn, env, operator, config } = session;

  const user = await searchUserPrompt(conn);
  if (!user) return;

  ui.sectionHeader("Personne concernee");
  renderKeyValue({
    "Email": user.email,
    "Nom": `${user.firstname} ${user.lastname}`.trim(),
    "CTID": String(user.CTID),
    "UUID": user.user_uuid,
  });

  const inventory = await gdprQ.getGdprInventory(conn, user.user_uuid);
  ui.sectionHeader("Donnees rattachees");
  if (inventory.length === 0) {
    ui.info("Aucune commande, aucun compte, aucune donnee de gamification.");
  } else {
    renderTable(["Donnees", "Lignes"], inventory.map(([label, n]) => [label, String(n)]));
  }

  const holds = await gdprQ.getGdprHolds(conn, user.user_uuid);
  ui.sectionHeader("Motifs de conservation");
  if (holds.length === 0) {
    ui.success("Aucun motif : effacement complet.");
  } else {
    ui.warn(`${holds.length} motif(s) : des donnees doivent etre conservees, le client sera anonymise.`);
    renderTable(["Motif", "Lignes"], holds.map((h) => [gdprQ.HOLD_LABELS[h.reason] ?? h.reason, String(h.count)]));
  }

  const mode: ErasureMode = holds.length === 0 ? "erase" : "anonymize";
  const description =
    mode === "erase"
      ? `EFFACEMENT COMPLET RGPD de ${user.email} (toutes ses donnees, compte compris, IRREVERSIBLE)`
      : `ANONYMISATION RGPD de ${user.email} (identite, gamification et sessions supprimees ; commandes, paiements et payouts gardes sans identite, IRREVERSIBLE)`;

  const confirmed = await confirmProductionAction(env, description);
  if (!confirmed) {
    ui.info("Action annulee.");
    return;
  }

  let result;
  try {
    result = await eraseUser(config, env, operator, user.user_uuid, user.email, mode);
  } catch (err) {
    if (err instanceof ErasureRefused) {
      ui.error(`Refuse, rien n'a ete modifie : ${err.message}`);
      return;
    }
    ui.error("Echec : model-command annule toute la transaction, rien n'a ete modifie.");
    throw err;
  }

  const rows = result.tables.reduce((sum, t) => sum + t.rows, 0);
  ui.success(
    mode === "erase"
      ? `Client efface : ${rows} ligne(s) supprimee(s).`
      : `Client anonymise : ${rows} ligne(s) modifiee(s) ou supprimee(s).`
  );
  if (result.tables.length > 0) {
    renderTable(
      ["Table", "Lignes"],
      result.tables.map((t) => [t.table, `${ACTION_LABELS[t.action] ?? t.action} : ${t.rows}`])
    );
  }
  ui.info("Trace ecrite par model-command dans le journal d'audit.");

  // La base ne suffit pas : ces systemes gardent la donnee de leur cote.
  ui.sectionHeader("A traiter hors base");
  if (result.broker_logins.length > 0) {
    ui.warn(`MT5 / cTrader : supprimer le(s) compte(s) ${result.broker_logins.join(", ")} cote serveur broker.`);
  } else {
    ui.info("MT5 / cTrader : aucun compte broker rattache.");
  }
  ui.warn(`Brevo : supprimer le contact ${user.email} (sinon il continue de recevoir les emails).`);
  ui.info("Geidea / Stripe : verifier l'absence de donnee client cote PSP.");
}
