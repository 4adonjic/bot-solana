import { useMemo, useState } from "react";
import type { BotLogEntry, BotStatus, BotTelemetry } from "./types";

const integer = new Intl.NumberFormat("fr-FR");
const clock = new Intl.DateTimeFormat("fr-FR", { timeStyle: "medium" });
const formatNumber = (value: number) => integer.format(value);

export function RunMonitor({ status, telemetry }: { status: BotStatus; telemetry: BotTelemetry | null }) {
  const sample = status.state === "starting" || (status.pid && telemetry?.pid !== status.pid) ? null : telemetry;
  const credits = sample ? sample.httpCredits + sample.websocketCredits : 0;
  const httpShare = credits && sample ? sample.httpCredits / credits * 100 : 0;

  return <section className="panel run-monitor" aria-labelledby="run-title">
    <div className="panel-head">
      <h2 id="run-title">Suivi du moteur</h2>
      {sample && <time className="panel-note" dateTime={new Date(sample.at).toISOString()}>
        Relevé à {clock.format(sample.at)}
      </time>}
    </div>
    {!sample ? <p className="empty">
      {status.state === "running" ? "En attente d’un relevé du flux DEX." : "Les compteurs apparaîtront au démarrage du moteur."}
    </p> : <>
      <div className="run-primary">
        <div><span>Crédits Helius estimés</span><strong>{formatNumber(credits)}</strong><small>Depuis le démarrage du moteur</small></div>
        <div className="run-memory"><span>Mémoire du moteur</span><strong>{formatNumber(sample.rssMiB)} <small>Mio</small></strong></div>
      </div>
      <div className="credit-split">
        <div className="credit-bar" aria-hidden="true">
          <span style={{ width: httpShare + "%" }} /><span style={{ width: (credits ? 100 - httpShare : 0) + "%" }} />
        </div>
        <div className="credit-legend">
          <span><i /> HTTP <b>{formatNumber(sample.httpCredits)}</b></span>
          <span><i /> WebSocket <b>{formatNumber(sample.websocketCredits)}</b></span>
        </div>
      </div>
      <dl className="run-details">
        <div><dt>Décodés au dernier relevé</dt><dd>{formatNumber(sample.transactionsDecoded)} / {formatNumber(sample.eventsReceived)}</dd></div>
        <div><dt>Décodages en erreur / file pleine</dt><dd>{formatNumber(sample.decodeErrors)} / {formatNumber(sample.queueFull)}</dd></div>
        <div><dt>Pauses WebSocket</dt><dd>{formatNumber(sample.websocketPauses)}</dd></div>
        <div><dt>Réponses HTTP 429 / requêtes</dt><dd className={sample.httpRateLimited ? "run-warning" : ""}>{formatNumber(sample.httpRateLimited)} / {formatNumber(sample.httpRequests)}</dd></div>
        <div><dt>Rejets de la file RPC</dt><dd className={sample.httpQueueRejected ? "run-warning" : ""}>{formatNumber(sample.httpQueueRejected)}</dd></div>
      </dl>
      {sample.paperRefusals && <>
        <h3>Refus Paper depuis le démarrage</h3>
        <dl className="run-details">
          <div><dt>Données manquantes</dt><dd>{formatNumber(sample.paperRefusals.missingData)}</dd></div>
          <div><dt>Liquidité insuffisante</dt><dd>{formatNumber(sample.paperRefusals.liquidity)}</dd></div>
          <div><dt>Risque du token</dt><dd>{formatNumber(sample.paperRefusals.security)}</dd></div>
          <div><dt>Règles de simulation ou cotation</dt><dd>{formatNumber(sample.paperRefusals.simulator)}</dd></div>
        </dl>
      </>}
    </>}
  </section>;
}

function describeLog(entry: BotLogEntry) {
  try {
    const event: { msg?: unknown; level?: unknown } = JSON.parse(entry.message);
    if (typeof event?.msg === "string" && typeof event.level === "number") {
      return { title: event.msg, level: event.level, raw: true };
    }
  } catch { /* Plain stderr and incomplete lines are displayed as text. */ }
  return { title: entry.message, level: entry.source === "error" ? 50 : 30, raw: false };
}

export function EngineJournal({ logs }: { logs: BotLogEntry[] }) {
  const [filter, setFilter] = useState("all");
  const rows = useMemo(() => logs.slice().reverse().map(entry => ({ entry, ...describeLog(entry) }))
    .filter(row => filter === "all" || row.level >= (filter === "error" ? 50 : 40))
    .slice(0, 25), [logs, filter]);
  return <section className="panel journal-panel" aria-labelledby="journal-title">
    <div className="panel-head">
      <h2 id="journal-title">Journal du moteur</h2>
      <select aria-label="Filtrer le journal" value={filter} onChange={event => setFilter(event.target.value)}>
        <option value="all">Tous les niveaux</option>
        <option value="warning">Alertes et erreurs</option>
        <option value="error">Erreurs seules</option>
      </select>
    </div>
    {rows.length ? <div className="journal-list">{rows.map(({ entry, title, level, raw }) => {
      const tone = level >= 50 ? "error" : level >= 40 ? "warning" : "info";
      const label = tone === "error" ? "Erreur" : tone === "warning" ? "Alerte" : "Info";
      const stamp = new Date(entry.at);
      const head = <><time dateTime={entry.at}>{clock.format(stamp)}</time><span className={"journal-level " + tone}>{label}</span><span>{title}</span></>;
      return raw
        ? <details className="journal-entry" key={entry.id}><summary>{head}</summary><pre>{entry.message}</pre></details>
        : <div className="journal-entry" key={entry.id}><div className="journal-line">{head}</div></div>;
    })}</div> : <p className="empty">{logs.length ? "Aucun événement pour ce filtre." : "Le journal se remplit au démarrage du moteur."}</p>}
  </section>;
}
