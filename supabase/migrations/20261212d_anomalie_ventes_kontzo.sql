-- ============================================================
-- 20261212d — Une facture Kontzo n'est pas une « facture sans ligne »
--
-- etat_ventes comptait en anomalie toute vente validée sans lignes.
-- Une vente enregistrée depuis Kontzo n'en a pas, par construction :
-- son détail est dans le PDF joint. Elle sortait donc en anomalie
-- (VTE-2026-0002, le premier enregistrement).
-- ============================================================

CREATE OR REPLACE FUNCTION public.etat_ventes()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'brouillons', (select count(*) from public.pieces
                   where nature = 'vente' and etat = 'brouillon'),
    'emises',     (select count(*) from public.pieces
                   where nature = 'vente' and etat = 'validee'),
    -- Le chiffre d'affaires ENCAISSÉ : c'est lui qui porte la TVA.
    'ca_encaisse', (
      select coalesce(sum(round(r.montant / (1 + p.taux_tva / 100), 2)), 0)
      from   public.reglements r join public.pieces p on p.id = r.piece_id
      where  p.nature = 'vente' and p.etat = 'validee'
        and  coalesce(r.moyen, '') <> 'compensation'),
    'tva_collectee', (
      select coalesce(sum(tva), 0) from public.v_tva_exigible where sens = 'credit'),
    'en_attente', (
      select coalesce(sum(net_a_payer - montant_regle), 0) from public.pieces
      where  nature = 'vente' and etat = 'validee'
        and  montant_regle < net_a_payer - 0.005),
    'nb_en_attente', (
      select count(*) from public.pieces
      where  nature = 'vente' and etat = 'validee'
        and  montant_regle < net_a_payer - 0.005),
    -- Impayée : échue ET non soldée. Avant l'échéance, elle attend.
    'impayees', (
      select count(*) from public.pieces
      where  nature = 'vente' and etat = 'validee'
        and  montant_regle < net_a_payer - 0.005
        and  date_echeance < current_date),
    'anomalies', (
      select count(*) from public.pieces p
      where  p.nature = 'vente' and p.etat = 'validee'
        -- Une facture Kontzo n'a pas de lignes ici : son détail est dans le PDF.
        and  ((p.origine <> 'externe'
               and not exists (select 1 from public.pieces_lignes l where l.piece_id = p.id))
              or p.acomptes_deduits > p.montant_ttc + 0.005
              or exists (select 1 from public.reglements r
                         where r.piece_id = p.id and r.date_reglement is null)))
  );
$function$;
