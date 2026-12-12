'use client';

/**
 * VENTES
 *
 * Règle qui gouverne l'écran : pour une prestation de services, la TVA
 * devient exigible à l'ENCAISSEMENT, pas à l'émission. Une facture émise
 * en septembre et payée en novembre relève de novembre.
 *
 * Les factures sont émises dans Kontzo. Cet écran ne les fabrique plus :
 * il les ENREGISTRE (PDF lu, montants confirmés), puis suit leur
 * encaissement. Les pièces émises autrefois par l'application restent
 * consultables telles quelles.
 */

import { useState } from 'react';
import Link from 'next/link';
import Reference from '@/components/Reference';
import SaisieVente from '@/components/SaisieVente';
import { money, date, daysUntil } from '@/lib/format';
import Alerte from '@/components/Alerte';
import {
  LIBELLE_STATUT_FACTURE, CLASSE_STATUT_FACTURE, LIBELLE_NATURE_FACTURE,
  type Facture,
} from '@/lib/types';
import styles from './ventes.module.css';

type Etat = {
  clients: number; devis_ouverts: number; factures: number;
  brouillons: number; en_attente: number; impayees: number;
  ca_encaisse: number; tva_collectee: number;
  ca_emis_non_encaisse: number; anomalies: number;
} | null;

type Props = {
  factures: Facture[];
  clients: string[];
  etat: Etat;
  peutGerer: boolean;
};

export default function ListeFactures({
  factures, clients, etat, peutGerer,
}: Props) {
  const [ouvert, setOuvert] = useState(false);
  const [vue, setVue] = useState<'ouvertes' | 'toutes'>('ouvertes');

  const ouvertes = factures.filter((f) =>
    ['brouillon', 'emise', 'partielle', 'impayee'].includes(f.statut)
  );
  const visibles = vue === 'ouvertes' ? ouvertes : factures;

  return (
    <>
      {/* ---------- Chiffres ---------- */}
      <div className="grid-cards" style={{ marginBottom: '1.25rem' }}>
        <div className="card">
          <p className="card__title">Chiffre d'affaires encaissé</p>
          <p className="amount" style={{ fontSize: '1.4rem', fontFamily: 'var(--display)', fontWeight: 600 }}>
            {money(Number(etat?.ca_encaisse ?? 0))}
          </p>
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.3rem' }}>
            HT · base de la TVA collectée
          </p>
        </div>
        <div className="card">
          <p className="card__title">TVA collectée</p>
          <p className="amount" style={{ fontSize: '1.4rem', fontFamily: 'var(--display)', fontWeight: 600 }}>
            {money(Number(etat?.tva_collectee ?? 0))}
          </p>
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.3rem' }}>
            Sur encaissements uniquement
          </p>
        </div>
        <div className="card" style={{ borderLeft: Number(etat?.ca_emis_non_encaisse ?? 0) > 0 ? '3px solid var(--warning)' : undefined }}>
          <p className="card__title">En attente de règlement</p>
          <p className="amount" style={{ fontSize: '1.4rem', fontFamily: 'var(--display)', fontWeight: 600 }}>
            {money(Number(etat?.ca_emis_non_encaisse ?? 0))}
          </p>
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.3rem' }}>
            {etat?.en_attente ?? 0} facture{(etat?.en_attente ?? 0) > 1 ? 's' : ''}
          </p>
        </div>
        <div className="card" style={{ borderLeft: (etat?.impayees ?? 0) > 0 ? '3px solid var(--danger)' : undefined }}>
          <p className="card__title">Impayées</p>
          <p className="amount" style={{
            fontSize: '1.4rem', fontFamily: 'var(--display)', fontWeight: 600,
            color: (etat?.impayees ?? 0) > 0 ? 'var(--danger)' : undefined,
          }}>
            {etat?.impayees ?? 0}
          </p>
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.3rem' }}>
            Échéance dépassée
          </p>
        </div>
      </div>

      {(etat?.anomalies ?? 0) > 0 && (
        <Alerte type="erreur" message={
          `${etat?.anomalies} anomalie(s) détectée(s) sur vos factures — acomptes incohérents, ` +
          'encaissement sans date, ou facture sans ligne.'
        } />
      )}

      {/* ---------- Enregistrement d'une facture Kontzo ---------- */}
      {peutGerer && (
        <div className="card" style={{ marginBottom: '1.25rem' }}>
          <div className={styles.barre}>
            <div>
              <p className="card__title">Factures Kontzo</p>
              <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.2rem', maxWidth: '62ch', lineHeight: 1.5 }}>
                Une facture déjà payée s&apos;enregistre depuis son virement, dans{' '}
                <Link href="/banque" style={{ color: 'var(--gold-ink)' }}>Banque</Link>.
                Ici, celles qui ne le sont pas encore : le virement les retrouvera.
              </p>
            </div>
            <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
              <Link href="/recherche" className="btn btn--ghost">Rechercher</Link>
              <button onClick={() => setOuvert(!ouvert)} className="btn btn--gold">
                {ouvert ? 'Fermer' : '+ Enregistrer une facture'}
              </button>
            </div>
          </div>
        </div>
      )}
      {peutGerer && ouvert && <SaisieVente clients={clients} />}

      {/* ---------- Liste ---------- */}
      <div className="card">
        <div className={styles.barre}>
          <p className="card__title">
            {vue === 'ouvertes' ? `En cours — ${ouvertes.length}` : `Toutes — ${factures.length}`}
          </p>
          <div className={styles.onglets}>
            <button onClick={() => setVue('ouvertes')}
              className={vue === 'ouvertes' ? styles.ongletActif : styles.onglet}>
              En cours
            </button>
            <button onClick={() => setVue('toutes')}
              className={vue === 'toutes' ? styles.ongletActif : styles.onglet}>
              Toutes
            </button>
          </div>
        </div>

        {visibles.length === 0 ? (
          <div className="etat-vide">
            <p>{vue === 'ouvertes' ? 'Aucune facture en cours.' : 'Aucune facture.'}</p>
            <p className="muted">
              Enregistrez ici les factures émises dans Kontzo. La TVA ne
              deviendra exigible qu&apos;à leur encaissement.
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table style={{ minWidth: 840, fontSize: 'var(--fs-sm)' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--g-300)' }}>
                  <th style={th}>Pièce</th>
                  <th style={th}>N° Kontzo</th>
                  <th style={th}>Client</th>
                  <th style={th} className="col-secondaire">Émise</th>
                  <th style={th}>Échéance</th>
                  <th style={{ ...th, textAlign: 'right' }}>Net à payer</th>
                  <th style={{ ...th, textAlign: 'right' }}>Statut</th>
                  <th style={{ ...th, textAlign: 'right' }}></th>
                </tr>
              </thead>
              <tbody>
                {visibles.map((f) => {
                  // Un avoir, ou toute pièce sans échéance propre, porte
                  // `date_echeance = null` — l'appeler sans garde faisait
                  // planter toute la page sur la première ligne concernée.
                  const j = f.date_echeance ? daysUntil(f.date_echeance) : null;
                  const enRetard = j !== null && j < 0
                    && ['emise', 'partielle', 'impayee'].includes(f.statut);
                  return (
                    <tr key={f.id} style={{
                      borderBottom: '1px solid var(--g-200)',
                      opacity: f.statut === 'annulee' ? 0.45 : 1,
                    }}>
                      <td style={td} className="mono">
                        <Reference id={f.id}
                          style={{ fontSize: '.72rem', color: 'var(--navy)', fontWeight: 600 }}>
                          {f.numero_piece ?? '—'}
                        </Reference>
                        {f.nature !== 'facture' && (
                          <span className="muted" style={{ display: 'block', fontSize: '.66rem' }}>
                            {LIBELLE_NATURE_FACTURE[f.nature]}
                          </span>
                        )}
                      </td>
                      <td style={td} className="mono">
                        {f.numero_externe ?? <span className="muted">—</span>}
                      </td>
                      <td style={{ ...td, fontWeight: 500 }}>
                        {f.clients?.nom ?? '—'}
                        {f.objet && (
                          <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)' }}>
                            {f.objet}
                          </span>
                        )}
                      </td>
                      <td style={td} className="col-secondaire">{date(f.date_emission)}</td>
                      <td style={td}>
                        {date(f.date_echeance)}
                        {enRetard && (
                          <span style={{ display: 'block', fontSize: '.68rem', color: 'var(--danger)', fontWeight: 600 }}>
                            +{Math.abs(j)} jours
                          </span>
                        )}
                      </td>
                      <td style={{ ...td, textAlign: 'right', fontWeight: 600 }} className="amount">
                        {money(Number(f.net_a_payer))}
                        {Number(f.montant_encaisse) > 0 && Number(f.montant_encaisse) < Number(f.net_a_payer) && (
                          <span className="muted" style={{ display: 'block', fontSize: '.66rem' }}>
                            {money(Number(f.montant_encaisse))} reçus
                          </span>
                        )}
                      </td>
                      <td style={{ ...td, textAlign: 'right' }}>
                        <span className={`badge ${CLASSE_STATUT_FACTURE[f.statut]}`}>
                          {LIBELLE_STATUT_FACTURE[f.statut]}
                        </span>
                        {f.encaisse_le && (
                          <span className="muted" style={{ display: 'block', fontSize: '.66rem', marginTop: '.2rem' }}>
                            le {date(f.encaisse_le)}
                          </span>
                        )}
                      </td>
                      <td style={{ ...td, textAlign: 'right' }}>
                        <Reference id={f.id} className="btn btn--ghost"
                          style={{ minHeight: 28, padding: '.15rem .6rem', fontSize: '.7rem' }}>
                          Ouvrir
                        </Reference>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '1rem', maxWidth: '68ch', lineHeight: 1.55 }}>
        Pour une prestation de services, la TVA est exigible à l'encaissement
        et non à l'émission. Une facture émise en septembre et réglée en
        novembre relève de la déclaration de novembre — c'est la date
        d'encaissement qui compte, pas celle de la facture.
      </p>
    </>
  );
}

const th: React.CSSProperties = {
  textAlign: 'left', padding: '.5rem .4rem', color: 'var(--g-500)',
  fontWeight: 500, whiteSpace: 'nowrap',
};
const td: React.CSSProperties = { padding: '.6rem .4rem', verticalAlign: 'top' };