'use client';

/**
 * UNE FACTURE KONTZO, VUE D'ICI
 *
 * La facture vit dans Kontzo ; l'application en tient l'écriture. Rien
 * ne s'y modifie : les montants sont ceux de la facture. Trois gestes :
 *   - lire le PDF joint ;
 *   - rattacher le virement du client, s'il est arrivé sans être reconnu ;
 *   - annuler une saisie erronée (une facture à corriger, elle, se
 *     corrige dans Kontzo par un avoir, qu'on enregistre ensuite ici).
 */

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { money, date } from '@/lib/format';
import { statutVente } from '@/lib/registre';
import { LIBELLE_STATUT_FACTURE, CLASSE_STATUT_FACTURE } from '@/lib/types';
import Alerte from '@/components/Alerte';

export type PieceKontzo = {
  id: string; numero_piece: string | null; numero_externe: string | null;
  nature: string; etat: string; date_piece: string;
  date_prestation: string | null; date_echeance: string | null;
  tiers_libelle: string | null; objet: string | null;
  montant_ht: number; taux_tva: number; montant_tva: number; montant_ttc: number;
  net_a_payer: number; montant_regle: number;
  motif_annulation: string | null; extrait_par_ia: boolean;
};

export type ReglementKontzo = {
  id: string; date_reglement: string; montant: number; moyen: string | null;
  operation: string | null; operation_id: string | null;
};

export type FichierKontzo = { id: string; nom: string; url: string | null };

export type OperationLibre = {
  id: string; numero_piece: string | null; date_operation: string;
  montant: number; contrepartie: string | null; libelle: string;
};

export default function DetailVenteExterne({
  piece, reglements, fichiers, operations, peutEncaisser, peutAnnuler,
}: {
  piece: PieceKontzo;
  reglements: ReglementKontzo[];
  fichiers: FichierKontzo[];
  operations: OperationLibre[];
  peutEncaisser: boolean;
  peutAnnuler: boolean;
}) {
  const router = useRouter();
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [operation, setOperation] = useState('');
  const [annulation, setAnnulation] = useState(false);
  const [motif, setMotif] = useState('');

  const avoir = piece.nature === 'avoir';
  const statut = statutVente(piece);
  const reste = Math.max(Number(piece.net_a_payer) - Number(piece.montant_regle), 0);

  async function rattacher() {
    const op = operations.find((o) => o.id === operation);
    if (!op) return;
    setErreur(null);
    setEnCours(true);
    const { error } = await createClient().rpc('encaisser_piece', {
      p_piece: piece.id,
      p_date: op.date_operation,
      p_montant: Math.min(Math.abs(Number(op.montant)), reste),
      p_moyen: 'virement',
      p_transaction: op.id,
    });
    if (error) { setErreur(error.message); setEnCours(false); return; }
    setOperation('');
    setEnCours(false);
    router.refresh();
  }

  async function annuler() {
    if (!motif.trim()) { setErreur('Indiquez le motif de l’annulation.'); return; }
    setErreur(null);
    setEnCours(true);
    const { error } = await createClient().rpc('annuler_piece', {
      p_id: piece.id, p_motif: motif.trim(),
    });
    if (error) { setErreur(error.message); setEnCours(false); return; }
    setAnnulation(false);
    setEnCours(false);
    router.refresh();
  }

  return (
    <>
      {erreur && <Alerte type="erreur" message={erreur} onFermer={() => setErreur(null)} />}

      <div className="card" style={{ marginBottom: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
          <div>
            <p className="card__title">{avoir ? 'Avoir Kontzo' : 'Facture Kontzo'} {piece.numero_externe}</p>
            <p style={{ fontSize: 'var(--fs-sm)', marginTop: '.3rem' }}>
              <strong>{piece.tiers_libelle}</strong>
              {piece.objet && <span className="muted"> · {piece.objet}</span>}
            </p>
          </div>
          <span className={`badge ${CLASSE_STATUT_FACTURE[statut]}`} style={{ alignSelf: 'flex-start' }}>
            {LIBELLE_STATUT_FACTURE[statut]}
          </span>
        </div>

        <dl style={grille}>
          <Champ cle="Écriture" valeur={piece.numero_piece ?? '—'} mono />
          <Champ cle="Date de la facture" valeur={date(piece.date_piece)} />
          <Champ cle="Prestation" valeur={piece.date_prestation ? date(piece.date_prestation) : '—'} />
          <Champ cle="Échéance" valeur={piece.date_echeance ? date(piece.date_echeance) : '—'} />
          <Champ cle="Total HT" valeur={money(Number(piece.montant_ht))} />
          <Champ cle={`TVA ${String(Number(piece.taux_tva)).replace('.', ',')} %`} valeur={money(Number(piece.montant_tva))} />
          <Champ cle="Total TTC" valeur={money(Number(piece.montant_ttc))} fort />
          <Champ cle={avoir ? 'Restant à rembourser' : 'Restant dû'} valeur={money(reste)} />
        </dl>

        {piece.etat === 'annulee' && (
          <p className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: '.8rem' }}>
            Saisie annulée{piece.motif_annulation ? ` : ${piece.motif_annulation}` : ''}.
          </p>
        )}
        {piece.extrait_par_ia && (
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.8rem' }}>
            Lue depuis le PDF, montants confirmés à l&apos;enregistrement.
          </p>
        )}
      </div>

      {/* ---------- Le document ---------- */}
      <div className="card" style={{ marginBottom: '1.25rem' }}>
        <p className="card__title">Document</p>
        {fichiers.length === 0 ? (
          <p className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: '.4rem' }}>
            Aucun PDF joint. La facture reste consultable dans Kontzo.
          </p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, marginTop: '.5rem' }}>
            {fichiers.map((f) => (
              <li key={f.id} style={{ fontSize: 'var(--fs-sm)', padding: '.25rem 0' }}>
                {f.url
                  ? <a href={f.url} target="_blank" rel="noopener" style={{ color: 'var(--gold-ink)' }}>{f.nom}</a>
                  : f.nom}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* ---------- Encaissement ---------- */}
      <div className="card" style={{ marginBottom: '1.25rem' }}>
        <p className="card__title">{avoir ? 'Remboursement' : 'Encaissement'}</p>
        {reglements.length === 0 ? (
          <p className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: '.4rem' }}>
            {avoir ? 'Pas encore remboursé.' : 'Pas encore encaissée. Le virement du client la retrouvera à son arrivée.'}
          </p>
        ) : (
          <table style={{ width: '100%', fontSize: 'var(--fs-sm)', marginTop: '.5rem' }}>
            <tbody>
              {reglements.map((r) => (
                <tr key={r.id} style={{ borderBottom: '1px solid var(--g-200)' }}>
                  <td style={{ padding: '.35rem .3rem' }}>{date(r.date_reglement)}</td>
                  <td style={{ padding: '.35rem .3rem' }} className="mono">
                    {r.operation_id
                      ? <Link href={`/banque/${r.operation_id}`} style={{ color: 'var(--navy)' }}>{r.operation ?? 'opération'}</Link>
                      : (r.moyen ?? '—')}
                  </td>
                  <td style={{ padding: '.35rem .3rem', textAlign: 'right' }} className="amount">
                    {money(Number(r.montant))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {peutEncaisser && !avoir && piece.etat === 'validee' && reste > 0.005 && operations.length > 0 && (
          <div style={{ display: 'flex', gap: '.6rem', flexWrap: 'wrap', alignItems: 'flex-end', marginTop: '1rem' }}>
            <label style={{ margin: 0, flex: '1 1 22rem' }}>
              <span>Rattacher un virement reçu</span>
              <select value={operation} onChange={(e) => setOperation(e.target.value)}>
                <option value="">Choisir une entrée d&apos;argent…</option>
                {operations.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.numero_piece} · {date(o.date_operation)} · {o.contrepartie ?? o.libelle} · {money(Math.abs(Number(o.montant)))}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={rattacher} disabled={!operation || enCours} className="btn btn--gold">
              Rattacher
            </button>
          </div>
        )}
      </div>

      {/* ---------- Erreur de saisie ---------- */}
      {peutAnnuler && piece.etat === 'validee' && (
        <div className="card">
          <p className="card__title">Erreur de saisie ?</p>
          <p className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.55, maxWidth: '70ch', marginTop: '.3rem' }}>
            Si la facture a été mal enregistrée ici (mauvais montant, mauvais client),
            annulez cette saisie puis enregistrez-la de nouveau : le virement
            éventuel est libéré. Si c&apos;est la facture elle-même qui est fausse,
            corrigez-la dans Kontzo par un avoir, puis enregistrez cet avoir.
          </p>
          {!annulation ? (
            <button onClick={() => setAnnulation(true)} className="btn btn--ghost" style={{ marginTop: '.8rem' }}>
              Annuler la saisie
            </button>
          ) : (
            <div style={{ display: 'flex', gap: '.6rem', flexWrap: 'wrap', alignItems: 'flex-end', marginTop: '.8rem' }}>
              <label style={{ margin: 0, flex: '1 1 22rem' }}>
                <span>Motif *</span>
                <input type="text" value={motif} onChange={(e) => setMotif(e.target.value)}
                  placeholder="Montant mal recopié" />
              </label>
              <button onClick={annuler} disabled={enCours} className="btn btn--danger">Confirmer l&apos;annulation</button>
              <button onClick={() => setAnnulation(false)} className="btn btn--ghost">Garder</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

function Champ({ cle, valeur, mono, fort }: { cle: string; valeur: string; mono?: boolean; fort?: boolean }) {
  return (
    <div>
      <dt className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{cle}</dt>
      <dd className={mono ? 'mono' : undefined}
        style={{ margin: 0, fontSize: 'var(--fs-sm)', fontWeight: fort ? 600 : 400 }}>
        {valeur}
      </dd>
    </div>
  );
}

const grille: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
  gap: '.9rem',
  marginTop: '1rem',
};
