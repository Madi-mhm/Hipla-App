import { notFound, redirect } from 'next/navigation';
import Header from '@/components/Header';
import { createClient } from '@/lib/supabase/server';
import { profilCourant } from '@/lib/auth';
import { peut } from '@/lib/permissions';
import type { Piece, LignePiece, Tiers, Reglement } from '@/lib/registre';
import DetailFacture, { type DevisRattachable } from './DetailFacture';
import DetailVenteExterne, {
  type PieceKontzo, type ReglementKontzo, type FichierKontzo, type OperationLibre,
} from './DetailVenteExterne';
import type { Prestation, TransactionQonto } from '@/lib/types';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profil = await profilCourant();
  if (!profil) redirect('/connexion');
  if (!peut(profil.role, 'ventes', 'read')) redirect('/');

  const supabase = await createClient();
  const { data: piece } = await supabase
    .from('pieces')
    .select('*, tiers(*)')
    .eq('id', id)
    .single();

  if (!piece || (piece.nature !== 'vente' && piece.nature !== 'avoir')) notFound();

  /* Une facture émise dans Kontzo : l'écriture se consulte, ne se
     modifie pas. Son document est le PDF joint, pas un rendu d'ici. */
  if (piece.origine === 'externe') {
    const [{ data: regs }, { data: justifs }, { data: libres }] = await Promise.all([
      supabase.from('reglements').select('id, date_reglement, montant, moyen, transaction_id, transactions_qonto(numero_piece)')
        .eq('piece_id', id).order('date_reglement'),
      supabase.from('justificatifs').select('id, chemin, nom_original').eq('piece_id', id),
      supabase.from('transactions_qonto')
        .select('id, numero_piece, date_operation, montant, contrepartie, libelle')
        .eq('statut_traitement', 'a_traiter').eq('statut_qonto', 'completed').eq('sens', 'credit')
        .order('date_operation', { ascending: false }).limit(30),
    ]);
    const fichiers: FichierKontzo[] = await Promise.all((justifs ?? []).map(async (j) => {
      const { data } = await supabase.storage.from('justificatifs').createSignedUrl(j.chemin, 3600);
      return { id: j.id, nom: j.nom_original ?? 'facture.pdf', url: data?.signedUrl ?? null };
    }));
    const reglements: ReglementKontzo[] = (regs ?? []).map((r) => {
      const t = r.transactions_qonto as { numero_piece: string | null } | { numero_piece: string | null }[] | null;
      const op = Array.isArray(t) ? t[0] : t;
      return {
        id: r.id, date_reglement: r.date_reglement, montant: Number(r.montant), moyen: r.moyen,
        operation: op?.numero_piece ?? null, operation_id: r.transaction_id,
      };
    });
    return (
      <>
        <Header section="ventes"
          titre={piece.numero_externe ?? piece.numero_piece ?? 'Facture Kontzo'}
          sousTitre={`${piece.tiers_libelle ?? ''} · ${piece.numero_piece ?? ''}`} />
        <div className="content">
          <DetailVenteExterne
            piece={piece as PieceKontzo}
            reglements={reglements}
            fichiers={fichiers}
            operations={(libres ?? []) as OperationLibre[]}
            peutEncaisser={peut(profil.role, 'ventes', 'validate')}
            peutAnnuler={peut(profil.role, 'ventes', 'delete')}
          />
        </div>
      </>
    );
  }

  const [{ data: lignes }, { data: prestations }, { data: entreprise },
         { data: credits }, { data: reglements }] =
    await Promise.all([
      supabase.from('pieces_lignes').select('*').eq('piece_id', id).order('ordre'),
      supabase.from('prestations').select('*').eq('actif', true).order('ordre'),
      supabase.from('entreprise').select('*').single(),
      supabase.from('transactions_qonto').select('*')
        .eq('statut_traitement', 'a_traiter')
        .eq('statut_qonto', 'completed')
        .eq('sens', 'credit')
        .order('date_operation', { ascending: false })
        .limit(30),
      supabase.from('reglements').select('*').eq('piece_id', id)
        .order('date_reglement'),
    ]);

  /* Le devis d'où vient cette facture.
     Le lien n'existait que dans un sens : le devis pointait sa facture,
     la facture ignorait son devis. Or c'est de la facture qu'on part
     quand un client conteste un prix — « c'était bien ce qui avait été
     chiffré ? ». La question n'avait pas de réponse à l'écran. */
  const { data: devisOrigine } = await supabase
    .from('pieces')
    .select('id, numero_piece, date_piece, montant_ttc')
    .eq('facture_issue_id', id)
    .maybeSingle();

  /* Les devis du même client encore libres.
     `accepter_devis` n'est pas le seul chemin : on chiffre, le client
     accepte au téléphone, on fait le travail et l'on facture directement.
     Les deux documents existent alors sans que rien ne les relie. */
  const { data: rattachables } = devisOrigine
    ? { data: [] }
    : await supabase.rpc('devis_rattachables', { p_facture: id });

  return (
    <>
      <Header section="ventes"
        // Le numéro n'est attribué qu'à l'émission : un brouillon n'en a
        // pas, et ne doit pas en afficher un faux.
        titre={piece.numero_piece ?? 'Facture — brouillon'}
        sousTitre={piece.tiers_libelle ?? ''}
      />
      <div className="content">
        <DetailFacture
          piece={piece as Piece & { tiers: Tiers | null }}
          lignes={(lignes ?? []) as LignePiece[]}
          reglements={(reglements ?? []) as Reglement[]}
          devisOrigine={devisOrigine ?? null}
          devisRattachables={(rattachables ?? []) as DevisRattachable[]}
          prestations={(prestations ?? []) as Prestation[]}
          entreprise={entreprise}
          creditsLibres={(credits ?? []) as TransactionQonto[]}
          peutGerer={peut(profil.role, 'ventes', 'update')}
          peutEncaisser={peut(profil.role, 'ventes', 'validate')}
        />
      </div>
    </>
  );
}
