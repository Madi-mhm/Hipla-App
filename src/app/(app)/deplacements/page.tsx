import Link from 'next/link';
import { redirect } from 'next/navigation';
import Header from '@/components/Header';
import Reference from '@/components/Reference';
import { createClient } from '@/lib/supabase/server';
import { profilCourant } from '@/lib/auth';
import { peut } from '@/lib/permissions';
import { money, date } from '@/lib/format';
import { indemniteKm, type LigneBareme } from '@/lib/comptabilite';
import { aujourdhuiIso } from '@/lib/dates';
import { LIBELLE_STATUT, CLASSE_STATUT, type Deplacement, type Vehicule } from '@/lib/types';
import ActionsValidation from '@/components/ActionsValidation';
import AvisBareme from '@/components/AvisBareme';
import ConstaterKm, { type EtatKm } from './ConstaterKm';
import AnnulerTrajet from './AnnulerTrajet';

export const metadata = { title: 'Déplacements — Hipla Comptable' };
export const dynamic = 'force-dynamic';

export default async function Page() {
  const profil = await profilCourant();
  if (!profil) redirect('/connexion');
  if (!peut(profil.role, 'depenses', 'read')) redirect('/');

  const supabase = await createClient();
  const annee = Number(aujourdhuiIso().slice(0, 4));

  const [{ data: dep }, { data: veh }, { data: bar }, { data: etatKm }, { data: cumuls },
         { data: indemnites }] =
    await Promise.all([
      supabase.from('deplacements')
        .select('*, vehicules(libelle, immatriculation, cv_fiscaux, motorisation, proprietaire_nom), profils!deplacements_cree_par_fkey(nom_complet)')
        .order('date_trajet', { ascending: false }).limit(200),
      supabase.from('vehicules').select('*').eq('actif', true),
      supabase.from('bareme_km').select('*').eq('annee', annee),
      // Ce qui attend d'être constaté : le calcul appartient à la base,
      // qui seule connaît le cumul annuel et les périodes déjà closes.
      supabase.rpc('km_a_constater'),
      // Cumul annuel par véhicule, calculé côté base sur TOUTE la table
      // (migration 102) — la liste `dep` ci-dessus est plafonnée à 200
      // lignes pour l'affichage du journal, et le barème étant
      // progressif, un cumul tronqué change le coefficient de chaque
      // kilomètre, pas seulement ceux au-delà de la 200e ligne.
      supabase.rpc('cumul_km_annuel', { p_annee: annee }),
      // Les écritures d'indemnités : chaque trajet sait désormais
      // laquelle l'a payé (`indemnite_id`).
      supabase.from('pieces').select('id, numero_piece, etat')
        .eq('nature', 'km').neq('etat', 'annulee'),
    ]);

  const deplacements = (dep ?? []) as Deplacement[];
  const vehicules = (veh ?? []) as Vehicule[];
  const bareme = (bar ?? []) as LigneBareme[];
  const attente = deplacements.filter((d) => d.statut === 'en_attente');
  const cumulsParVehicule = new Map<string, number>(
    ((cumuls ?? []) as Array<{ vehicule_id: string; km: number }>)
      .map((c) => [c.vehicule_id, Number(c.km)])
  );

  // Cumul annuel par véhicule : le coefficient du barème dépend du total
  // parcouru sur l'année, pas de chaque trajet pris isolément.
  const parVehicule = vehicules.map((v) => {
    const km = cumulsParVehicule.get(v.id) ?? 0;
    return {
      vehicule: v,
      km,
      indemnite: indemniteKm(km, v.cv_fiscaux, bareme, v.motorisation === 'electrique'),
    };
  });

  const totalIndemnite = parVehicule.reduce((s, x) => s + x.indemnite, 0);
  const peutValider = peut(profil.role, 'depenses', 'validate');
  const peutCreer = peut(profil.role, 'depenses', 'create');

  // Un trajet validé s'annule tant que SON indemnité n'est pas constatée.
  // Celle d'un autre associé, même à la même date, ne le concerne pas.
  // Même règle que `annuler_trajet`, qui refuse le reste.
  const indemnitesActives = new Map(
    ((indemnites ?? []) as Array<{ id: string; numero_piece: string | null }>)
      .map((p) => [p.id, p.numero_piece ?? 'en attente'])
  );
  const annulables = new Set(peutValider ? deplacements
    .filter((d) => d.statut === 'validee'
      && !(d.indemnite_id && indemnitesActives.has(d.indemnite_id)))
    .map((d) => d.id) : []);

  return (
    <>
      <Header section="deplacements" titre="Déplacements" sousTitre={`Indemnités kilométriques ${annee}`} />

      <div className="content">
        {/*
          Les trajets s'accumulent sans jamais devenir une charge tant
          qu'on ne les constate pas. Ce bloc est le seul chemin qui les
          transforme en écriture — et en créance sur la société.
        */}
        {vehicules.length > 0 && etatKm && (
          <ConstaterKm etat={etatKm as EtatKm} peutConstater={peutValider} />
        )}
        {/* ConstaterKm prévient déjà quand des trajets attendent ; sinon,
            l'absence du barème ne se voyait qu'à des indemnités à 0 €. */}
        {vehicules.length > 0 && bareme.length === 0
          && (etatKm as EtatKm | null)?.bareme_renseigne !== false && (
          <AvisBareme annee={annee} />
        )}

        {vehicules.length === 0 ? (
          <div className="card">
            <p>Aucun véhicule enregistré.</p>
            <p className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: '.5rem' }}>
              Ajoutez d'abord un véhicule dans Réglages → Véhicules.
            </p>
          </div>
        ) : (
          <>
            <div className="grid-cards" style={{ marginBottom: '1.25rem' }}>
              {parVehicule.map((x) => (
                <div key={x.vehicule.id} className="card">
                  <p className="card__title">{x.vehicule.libelle}</p>
                  <p className="amount" style={{ fontSize: '1.35rem', fontFamily: 'var(--display)', fontWeight: 600 }}>
                    {money(x.indemnite)}
                  </p>
                  <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.35rem' }}>
                    {x.km.toLocaleString('fr-FR')} km · {x.vehicule.cv_fiscaux} CV
                    {x.vehicule.motorisation === 'electrique' && ' · +20 % électrique'}
                  </p>
                </div>
              ))}
              <div className="card" style={{ borderLeft: '3px solid var(--gold)' }}>
                <p className="card__title">Total à rembourser</p>
                <p className="amount" style={{ fontSize: '1.35rem', fontFamily: 'var(--display)', fontWeight: 600 }}>
                  {money(totalIndemnite)}
                </p>
                <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.35rem' }}>
                  Exonéré d'impôt et de cotisations
                </p>
              </div>
            </div>

            {peutCreer && (
              <div style={{ marginBottom: '1.25rem' }}>
                <Link href="/deplacements/nouveau" className="btn btn--gold">+ Nouveau trajet</Link>
              </div>
            )}

            {attente.length > 0 && (
              <div className="card" style={{ marginBottom: '1.25rem', borderLeft: '3px solid var(--warning)' }}>
                <p className="card__title" style={{ color: 'var(--warning)' }}>À valider — {attente.length}</p>
                <Tableau lignes={attente} peutValider={peutValider} />
              </div>
            )}

            <div className="card">
              <p className="card__title">Journal des trajets</p>
              {deplacements.length === 0 ? (
                <p className="muted" style={{ fontSize: 'var(--fs-sm)', padding: '1rem 0' }}>
                  Aucun trajet enregistré. Le journal est ce qui justifie l'indemnité :
                  sans lui, le remboursement n'est pas défendable en contrôle.
                </p>
              ) : (
                <Tableau lignes={deplacements} peutValider={false} annulables={annulables}
                  indemnites={indemnitesActives} />
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function Tableau({ lignes, peutValider, annulables, indemnites }: {
  lignes: Deplacement[]; peutValider: boolean; annulables?: Set<string>;
  indemnites?: Map<string, string>;
}) {
  return (
    <div className="table-scroll">
      <table style={{ minWidth: 620, fontSize: 'var(--fs-sm)' }}>
        <thead>
          <tr style={{ borderBottom: '1px solid var(--g-300)' }}>
            <th style={th}>Pièce</th>
            <th style={th}>Date</th>
            <th style={th}>Trajet</th>
            <th style={th} className="col-secondaire">Véhicule</th>
            <th style={th} className="col-secondaire">Motif</th>
            <th style={{ ...th, textAlign: 'right' }}>Km</th>
            <th style={{ ...th, textAlign: 'right' }}>Statut</th>
            <th style={{ ...th, textAlign: 'right' }}></th>
            {peutValider && <th style={{ ...th, textAlign: 'right' }}>Action</th>}
          </tr>
        </thead>
        <tbody>
          {lignes.map((d) => (
            <tr key={d.id} style={{
            borderBottom: '1px solid var(--g-200)',
            opacity: d.statut === 'annulee' ? 0.45 : 1,
          }}>
              <td style={td} className="mono">
                {/* `d.numero_piece` (TRJ-) numérote le trajet, qui n'est pas
                    une pièce comptable. L'écriture qui l'a indemnisé (KM-)
                    regroupe plusieurs trajets ; elle s'affiche dessous. */}
                <span style={{ fontSize: '.72rem', color: 'var(--g-500)' }}>
                  {d.numero_piece ?? '—'}
                </span>
                {d.indemnite_id && indemnites?.has(d.indemnite_id) && (
                  <Reference id={d.indemnite_id}
                    style={{ display: 'block', fontSize: '.66rem', color: 'var(--navy)' }}>
                    {indemnites.get(d.indemnite_id)}
                  </Reference>
                )}
              </td>
              <td style={td}>{date(d.date_trajet)}</td>
              <td style={{ ...td, fontWeight: 500 }}>
                {d.depart} → {d.arrivee}
                {d.aller_retour && <span className="badge badge--neutral" style={{ marginLeft: '.4rem' }}>A/R</span>}
              </td>
              <td style={td} className="col-secondaire">
                {d.vehicules?.libelle ?? '—'}
                {d.vehicules?.proprietaire_nom && (
                  <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)' }}>
                    {d.vehicules.proprietaire_nom}
                  </span>
                )}
              </td>
              <td style={td} className="col-secondaire">
                {d.motif}
                {d.statut === 'annulee' && d.motif_annulation && (
                  <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)' }}>
                    Annulé : {d.motif_annulation}
                  </span>
                )}
              </td>
              <td style={{ ...td, textAlign: 'right' }} className="amount">
                {(Number(d.kilometres) * (d.aller_retour ? 2 : 1)).toLocaleString('fr-FR')}
              </td>
              <td style={{ ...td, textAlign: 'right' }}>
                <span className={`badge ${CLASSE_STATUT[d.statut]}`}>{LIBELLE_STATUT[d.statut]}</span>
              </td>
              {/* Même client, même adresse, souvent le même kilométrage.
                  Pour un contrat hebdomadaire, c'est cinquante-deux fois
                  quatre champs à retaper — seule la date change. */}
              <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                <Link href={`/deplacements/nouveau?refaire=${d.id}`}
                  className="btn btn--ghost btn--sm">
                  Refaire
                </Link>
                {annulables?.has(d.id) && (
                  <>
                    {' '}
                    <AnnulerTrajet id={d.id}
                      resume={`${d.numero_piece ?? 'Trajet'} du ${date(d.date_trajet)} · ${d.depart} → ${d.arrivee}`} />
                  </>
                )}
              </td>
              {peutValider && (
                <td style={{ ...td, textAlign: 'right' }}>
                  <ActionsValidation table="deplacements" id={d.id}
                    resume={`${d.numero_piece ?? ''} · ${d.depart} → ${d.arrivee} · ${Number(d.kilometres) * (d.aller_retour ? 2 : 1)} km`} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const th: React.CSSProperties = {
  textAlign: 'left', padding: '.5rem .4rem', color: 'var(--g-500)', fontWeight: 500, whiteSpace: 'nowrap',
};
const td: React.CSSProperties = { padding: '.65rem .4rem', verticalAlign: 'top' };
