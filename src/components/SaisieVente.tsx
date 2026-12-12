'use client';

/**
 * ENREGISTRER UNE FACTURE KONTZO
 *
 * Les factures sont émises dans Kontzo. L'application ne les fabrique
 * plus : elle les enregistre, pour que le chiffre d'affaires, la TVA
 * collectée et la banque soient justes.
 *
 * Deux portes, un seul formulaire :
 *   - depuis une ENTRÉE d'argent (Banque → opération) : le virement est
 *     connu, la facture lui est rattachée d'office. Si la facture a été
 *     déposée dans Qonto, elle est déjà là et se lit en un clic ;
 *   - depuis Ventes, pour une facture pas encore payée : le virement,
 *     quand il arrivera, la retrouvera tout seul (rapprochement).
 *
 * Le PDF est lu par le modèle, mais rien n'est enregistré sans que
 * l'utilisateur ait vu et confirmé les montants.
 */

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { money, date, montantSaisi } from '@/lib/format';
import Alerte from '@/components/Alerte';

export type OperationVente = {
  id: string;
  numero_piece: string | null;
  date_operation: string;
  montant: number;
  sens: 'debit' | 'credit';
  contrepartie: string | null;
  libelle: string;
  chemin_justificatif: string | null;
  nom_justificatif: string | null;
  type_justificatif: string | null;
};

type Props = {
  /** L'entrée d'argent qui paie la facture, si l'on part de la banque. */
  operation?: OperationVente | null;
  /** URL signée du fichier déposé dans Qonto, s'il y en a un. */
  urlQonto?: string | null;
  /** Clients connus, proposés à la saisie. */
  clients: string[];
};

const TAUX = [20, 10, 5.5, 2.1, 0];

function deuxDecimales(n: number): string {
  return n.toFixed(2).replace('.', ',');
}

/** Le type réel d'un fichier : l'extension est plus fiable que la banque. */
function typeFichier(declare: string | null | undefined, nom: string | null | undefined): string {
  const ext = (nom ?? '').toLowerCase().split('.').pop() ?? '';
  const types: Record<string, string> = {
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
    jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  };
  return types[ext] ?? declare ?? 'application/pdf';
}

async function enBase64(blob: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = () => rej(new Error('Lecture du fichier impossible'));
    r.readAsDataURL(blob);
  });
}

export default function SaisieVente({ operation, urlQonto, clients }: Props) {
  const router = useRouter();
  const depuisBanque = !!operation;
  const montantBanque = operation ? Math.abs(Number(operation.montant)) : null;

  const [fichier, setFichier] = useState<File | null>(null);
  const [lecture, setLecture] = useState(false);
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [avertissement, setAvertissement] = useState<string | null>(null);
  const [lu, setLu] = useState<{ confiance: number; remarques: string | null } | null>(null);

  const [avoir, setAvoir] = useState(operation?.sens === 'debit');
  const [client, setClient] = useState(operation?.contrepartie ?? '');
  const [numero, setNumero] = useState('');
  const [dateFacture, setDateFacture] = useState(operation?.date_operation ?? '');
  const [datePrestation, setDatePrestation] = useState('');
  const [dateEcheance, setDateEcheance] = useState('');
  const [objet, setObjet] = useState('');
  const [taux, setTaux] = useState<number>(20);
  const [ttc, setTtc] = useState(montantBanque !== null ? deuxDecimales(montantBanque) : '');
  const [ht, setHt] = useState(montantBanque !== null ? deuxDecimales(montantBanque / 1.2) : '');
  const [tva, setTva] = useState(montantBanque !== null
    ? deuxDecimales(montantBanque - Math.round(montantBanque / 1.2 * 100) / 100) : '');

  /** Le TTC et le taux décident ; HT et TVA s'en déduisent, puis restent modifiables. */
  function recalculer(nouveauTtc: string, nouveauTaux: number) {
    const v = montantSaisi(nouveauTtc);
    if (v === null || !Number.isFinite(v)) return;
    const h = Math.round((v / (1 + nouveauTaux / 100)) * 100) / 100;
    setHt(deuxDecimales(h));
    setTva(deuxDecimales(Math.round((v - h) * 100) / 100));
  }

  const vHt = montantSaisi(ht) ?? NaN;
  const vTva = montantSaisi(tva) ?? NaN;
  const vTtc = montantSaisi(ttc) ?? NaN;
  const coherent = Number.isFinite(vHt + vTva + vTtc) && Math.abs(vHt + vTva - vTtc) < 0.02;
  const egalBanque = montantBanque === null || Math.abs(vTtc - montantBanque) < 0.005;

  /** Lit le PDF Kontzo (déposé ici ou dans Qonto) et remplit les champs. */
  async function lire() {
    setErreur(null);
    setAvertissement(null);
    setLecture(true);
    try {
      let blob: Blob;
      let nom: string;
      let type: string;
      if (fichier) {
        blob = fichier; nom = fichier.name; type = typeFichier(fichier.type, fichier.name);
      } else if (urlQonto && operation) {
        const r = await fetch(urlQonto);
        blob = await r.blob();
        nom = operation.nom_justificatif ?? 'facture.pdf';
        type = typeFichier(operation.type_justificatif, operation.nom_justificatif);
      } else {
        setErreur('Choisissez d’abord le PDF de la facture.');
        setLecture(false);
        return;
      }

      const res = await fetch('/api/extraction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fichier: await enBase64(blob), typeMime: type, nomFichier: nom,
          taille: blob.size, mode: 'vente',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.succes) {
        setErreur(data.erreur ?? 'Lecture impossible : saisissez les champs à la main.');
        setLecture(false);
        return;
      }

      const e = data.extrait ?? {};
      if (e.type_document === 'avoir') setAvoir(true);
      if (e.client) setClient(String(e.client));
      if (e.numero_facture) setNumero(String(e.numero_facture));
      if (e.date) setDateFacture(String(e.date));
      if (e.date_prestation) setDatePrestation(String(e.date_prestation));
      if (e.date_echeance) setDateEcheance(String(e.date_echeance));
      if (e.description) setObjet(String(e.description));
      if (typeof e.taux_tva === 'number') setTaux(e.taux_tva);
      if (typeof e.montant_ttc === 'number') setTtc(deuxDecimales(e.montant_ttc));
      if (typeof e.montant_ht === 'number') setHt(deuxDecimales(e.montant_ht));
      if (typeof e.montant_tva === 'number') setTva(deuxDecimales(e.montant_tva));
      setLu({ confiance: Number(e.confiance ?? 0), remarques: e.remarques ?? null });

      if (data.dejaEnregistree) {
        setAvertissement(
          `Cette facture semble déjà enregistrée : ${data.dejaEnregistree.numero_piece} · `
          + `${data.dejaEnregistree.tiers_libelle} · ${money(Number(data.dejaEnregistree.montant_ttc))}.`);
      }
    } catch (err) {
      setErreur(err instanceof Error ? err.message : 'Lecture impossible');
    }
    setLecture(false);
  }

  async function enregistrer() {
    setErreur(null);
    if (!client.trim()) { setErreur('Le client est obligatoire.'); return; }
    if (!numero.trim()) { setErreur('Le numéro de la facture Kontzo est obligatoire.'); return; }
    if (!dateFacture) { setErreur('La date de la facture est obligatoire.'); return; }
    if (!coherent) { setErreur('HT + TVA doit faire le TTC.'); return; }
    if (depuisBanque && !egalBanque) {
      setErreur(`La facture fait ${money(vTtc)}, le virement ${money(montantBanque)}. `
        + 'Pour un paiement partiel ou groupé, enregistrez la facture depuis Ventes, '
        + 'puis rattachez le virement à l’opération.');
      return;
    }

    setEnCours(true);
    const supabase = createClient();
    const { data, error } = await supabase.rpc('importer_vente', {
      p_client: client.trim(),
      p_date: dateFacture,
      p_numero: numero.trim(),
      p_montant_ht: vHt,
      p_taux_tva: taux,
      p_montant_tva: vTva,
      p_montant_ttc: vTtc,
      p_objet: objet.trim() || null,
      p_date_prestation: datePrestation || null,
      p_avoir: avoir,
      p_transaction: operation?.id ?? null,
      p_extrait_ia: lu !== null,
      p_confiance: lu?.confiance ?? null,
      p_date_echeance: dateEcheance || null,
    });
    if (error) { setErreur(error.message); setEnCours(false); return; }

    const piece = data as { id: string; numero_piece: string };

    // Le PDF accompagne la pièce : déposé ici, ou repris de Qonto.
    if (fichier) {
      const chemin = `${piece.id}/${Date.now()}-${fichier.name}`;
      const { error: eUp } = await supabase.storage.from('justificatifs').upload(chemin, fichier);
      if (!eUp) {
        await supabase.rpc('rattacher_justificatif', {
          p_piece: piece.id, p_chemin: chemin, p_nom: fichier.name,
          p_type: typeFichier(fichier.type, fichier.name), p_taille: fichier.size,
        });
      } else {
        setErreur(`${piece.numero_piece} enregistrée, mais le PDF n’a pas pu être joint : ${eUp.message}`);
        setEnCours(false);
        router.push(`/ventes/${piece.id}`);
        return;
      }
    } else if (operation?.chemin_justificatif) {
      await supabase.rpc('rattacher_justificatif_qonto', {
        p_transaction: operation.id, p_piece: piece.id,
      });
    }

    router.push(`/ventes/${piece.id}`);
    router.refresh();
  }

  return (
    <div className="card" style={{ marginBottom: '1.25rem', borderLeft: '3px solid var(--success)' }}>
      <p className="card__title">
        {depuisBanque
          ? (operation?.sens === 'credit' ? 'C’est une vente : facture Kontzo' : 'Remboursement d’un client : avoir Kontzo')
          : 'Enregistrer une facture Kontzo'}
      </p>
      <p className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.55, maxWidth: '70ch', marginBottom: '.9rem' }}>
        {depuisBanque
          ? <>La facture est enregistrée en vente et rattachée à ce virement de{' '}
              {money(montantBanque)} : la TVA collectée devient due ce jour-là.</>
          : <>La facture est enregistrée en vente, en attente d&apos;encaissement.
              Quand le virement arrivera, l&apos;opération bancaire la proposera.</>}
      </p>

      {erreur && <Alerte type="erreur" message={erreur} onFermer={() => setErreur(null)} />}
      {avertissement && <Alerte type="info" message={avertissement} onFermer={() => setAvertissement(null)} />}

      {/* Le document */}
      <div style={{ display: 'flex', gap: '.7rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1rem' }}>
        {operation?.chemin_justificatif && !fichier ? (
          <span style={{ fontSize: 'var(--fs-sm)' }}>
            PDF déposé dans Qonto : <strong>{operation.nom_justificatif ?? 'document'}</strong>
          </span>
        ) : (
          <label style={{ margin: 0 }}>
            <span>PDF de la facture</span>
            <input type="file" accept="application/pdf,image/*"
              onChange={(e) => setFichier(e.target.files?.[0] ?? null)} />
          </label>
        )}
        <button type="button" onClick={lire} className="btn btn--ghost"
          disabled={lecture || (!fichier && !(urlQonto && operation?.chemin_justificatif))}>
          {lecture ? 'Lecture…' : 'Lire la facture'}
        </button>
        {lu && (
          <span className={`badge ${lu.confiance >= 0.85 ? 'badge--success' : 'badge--warning'}`}>
            Lue · confiance {Math.round(lu.confiance * 100)} %
          </span>
        )}
      </div>
      {lu?.remarques && (
        <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginBottom: '.8rem' }}>{lu.remarques}</p>
      )}

      <div style={grille}>
        <label><span>Document</span>
          <select value={avoir ? 'avoir' : 'facture'} disabled={depuisBanque}
            onChange={(e) => setAvoir(e.target.value === 'avoir')}>
            <option value="facture">Facture</option>
            <option value="avoir">Avoir (remboursement client)</option>
          </select></label>

        <label><span>Client *</span>
          <input type="text" value={client} list="clients-kontzo"
            onChange={(e) => setClient(e.target.value)} />
          <datalist id="clients-kontzo">
            {clients.map((c) => <option key={c} value={c} />)}
          </datalist></label>

        <label><span>N° de facture Kontzo *</span>
          <input type="text" value={numero} onChange={(e) => setNumero(e.target.value)} /></label>

        <label><span>Date de la facture *</span>
          <input type="date" value={dateFacture} onChange={(e) => setDateFacture(e.target.value)} /></label>

        <label><span>Date de la prestation</span>
          <input type="date" value={datePrestation} onChange={(e) => setDatePrestation(e.target.value)} /></label>

        {!depuisBanque && (
          <label><span>Échéance</span>
            <input type="date" value={dateEcheance} onChange={(e) => setDateEcheance(e.target.value)} /></label>
        )}

        <label style={{ gridColumn: '1 / -1' }}><span>Objet</span>
          <input type="text" value={objet} placeholder="Ménage fin de séjour — chalet"
            onChange={(e) => setObjet(e.target.value)} /></label>

        <label><span>Total TTC *</span>
          <input type="text" inputMode="decimal" value={ttc}
            onChange={(e) => { setTtc(e.target.value); recalculer(e.target.value, taux); }} /></label>

        <label><span>Taux de TVA</span>
          <select value={taux} onChange={(e) => { const t = Number(e.target.value); setTaux(t); recalculer(ttc, t); }}>
            {TAUX.map((t) => <option key={t} value={t}>{String(t).replace('.', ',')} %</option>)}
          </select></label>

        <label><span>Total HT</span>
          <input type="text" inputMode="decimal" value={ht} onChange={(e) => setHt(e.target.value)} /></label>

        <label><span>TVA</span>
          <input type="text" inputMode="decimal" value={tva} onChange={(e) => setTva(e.target.value)} /></label>
      </div>

      <p className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: '.7rem', lineHeight: 1.5 }}>
        Recopiez les totaux de la facture, au centime : HT au 706, TVA collectée, TTC au client.
        {!coherent && Number.isFinite(vTtc) && <strong style={{ color: 'var(--danger)' }}> HT + TVA ≠ TTC.</strong>}
        {depuisBanque && !egalBanque && Number.isFinite(vTtc) && (
          <strong style={{ color: 'var(--danger)' }}> Le TTC diffère du virement ({money(montantBanque)}).</strong>
        )}
      </p>

      <div style={{ marginTop: '1rem' }}>
        <button onClick={enregistrer} disabled={enCours || lecture} className="btn btn--gold">
          {enCours ? 'Enregistrement…' : depuisBanque
            ? (avoir ? 'Enregistrer l\u2019avoir et le rattacher' : 'Enregistrer la vente et la rattacher')
            : `Enregistrer ${avoir ? 'l’avoir' : 'la facture'}`}
        </button>
        {operation && (
          <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginLeft: '.8rem' }}>
            Virement {operation.numero_piece} du {date(operation.date_operation)}
          </span>
        )}
      </div>
    </div>
  );
}

const grille: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(13rem, 1fr))',
  gap: '.9rem',
};
