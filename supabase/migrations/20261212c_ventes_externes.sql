-- ============================================================
-- 20261212c — VENTES FACTURÉES AILLEURS (KONTZO)
--
-- Les factures sont désormais émises dans Kontzo. L'application ne
-- les fabrique plus : elle les ENREGISTRE, à partir du PDF, pour que
-- le chiffre d'affaires, la TVA collectée et la banque soient justes.
--
-- importer_vente() crée une pièce « vente » (ou « avoir ») validée :
--   - numéro interne VTE-/AVO-, numéro Kontzo dans numero_externe ;
--   - 411 / 706 / 44574, la TVA passant en 44571 à l'encaissement
--     (prestations de services : TVA exigible à l'encaissement) ;
--   - rapprochée de l'opération bancaire si elle est donnée, sinon
--     en attente d'encaissement, et le moteur d'appariement la
--     proposera quand le virement arrivera.
-- Le même numéro Kontzo ne peut pas être enregistré deux fois.
--
-- Rien n'est supprimé : les fonctions de facturation restent en base
-- (la facture VTE-2026-0001 émise par l'application en dépend pour
-- son PDF), l'interface ne les propose simplement plus.
-- ============================================================

CREATE OR REPLACE FUNCTION public.importer_vente(
  p_client          text,
  p_date            date,
  p_numero          text,
  p_montant_ht      numeric,
  p_taux_tva        numeric,
  p_montant_tva     numeric,
  p_montant_ttc     numeric,
  p_objet           text    DEFAULT NULL::text,
  p_date_prestation date    DEFAULT NULL::date,
  p_avoir           boolean DEFAULT false,
  p_transaction     uuid    DEFAULT NULL::uuid,
  p_notes           text    DEFAULT NULL::text,
  p_extrait_ia      boolean DEFAULT false,
  p_confiance       numeric DEFAULT NULL::numeric,
  p_date_echeance   date    DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  t        record;
  v_numero text := nullif(trim(coalesce(p_numero, '')), '');
  v_client text := nullif(trim(coalesce(p_client, '')), '');
  v_ht     numeric := round(abs(coalesce(p_montant_ht, 0)), 2);
  v_tva    numeric := round(abs(coalesce(p_montant_tva, 0)), 2);
  v_ttc    numeric := round(abs(coalesce(p_montant_ttc, 0)), 2);
  v_tiers  uuid;
  v_id     uuid;
  v_piece  text;
  v_existe text;
  v_regle  jsonb;
  v_delai  smallint;
begin
  if auth.uid() is not null and not public.a_permission('ventes', 'create') then
    raise exception 'Permission insuffisante';
  end if;

  if v_client is null then raise exception 'Le client est obligatoire.'; end if;
  if v_numero is null then
    raise exception 'Le numéro de la facture Kontzo est obligatoire : c''est lui qui la retrouve.';
  end if;
  if p_date is null then raise exception 'La date de la facture est obligatoire.'; end if;
  if v_ttc <= 0 then raise exception 'Montant TTC nul.'; end if;
  if abs(v_ht + v_tva - v_ttc) >= 0.02 then
    raise exception 'HT (%) + TVA (%) ne font pas le TTC (%). Vérifiez les montants.',
      to_char(v_ht, 'FM999999990D00'), to_char(v_tva, 'FM999999990D00'),
      to_char(v_ttc, 'FM999999990D00');
  end if;

  -- Une facture ne s'enregistre qu'une fois.
  select numero_piece into v_existe
  from   public.pieces
  where  nature in ('vente', 'avoir') and etat <> 'annulee'
    and  lower(trim(numero_externe)) = lower(v_numero)
  limit  1;
  if found then
    raise exception 'La facture % est déjà enregistrée (%).', v_numero, v_existe;
  end if;

  if p_transaction is not null then
    select * into t from public.transactions_qonto where id = p_transaction;
    if not found then raise exception 'Opération bancaire introuvable'; end if;
    if t.statut_traitement <> 'a_traiter' then
      raise exception 'Cette opération est déjà traitée.';
    end if;
    if p_avoir and t.sens <> 'debit' then
      raise exception 'Un avoir remboursé au client se rattache à une SORTIE d''argent.';
    end if;
    if not p_avoir and t.sens <> 'credit' then
      raise exception 'Une facture encaissée se rattache à une ENTRÉE d''argent.';
    end if;
    if abs(abs(t.montant) - v_ttc) >= 0.005 then
      raise exception
        'La facture fait % € TTC, le virement % €. Pour un paiement partiel ou '
        'groupé, enregistrez la facture depuis Ventes, puis rattachez le virement.',
        to_char(v_ttc, 'FM999999990D00'), to_char(abs(t.montant), 'FM999999990D00');
    end if;
  end if;

  v_tiers := public.trouver_ou_creer_tiers(v_client, false, true);
  update public.tiers set est_client = true where id = v_tiers and not est_client;
  select delai_paiement into v_delai from public.tiers where id = v_tiers;

  insert into public.pieces (
    nature, sens, origine, date_piece,
    tiers_id, tiers_libelle, objet, compte,
    montant_ht, taux_tva, montant_tva, montant_ttc,
    tva_comptable, type_operation, regime_tva,
    etat, moyen_paiement, attendu_en_banque,
    delai_paiement, date_echeance, date_prestation,
    numero_externe, notes, extrait_par_ia, confiance_extraction,
    cree_par, valide_par, valide_le
  ) values (
    case when p_avoir then 'avoir' else 'vente' end,
    case when p_avoir then 'debit' else 'credit' end,
    'externe', p_date,
    v_tiers, v_client,
    coalesce(nullif(trim(coalesce(p_objet, '')), ''),
             case when p_avoir then 'Avoir Kontzo ' else 'Facture Kontzo ' end || v_numero),
    '706',
    v_ht, coalesce(p_taux_tva, 0), v_tva, v_ttc,
    -- La TVA collectée vaut la TVA facturée ; elle devient exigible à
    -- l'encaissement (v_tva_exigible lit les règlements).
    v_tva, 'service', 'france',
    'validee', 'virement', true,
    -- L'échéance imprimée sur la facture ; à défaut, le délai du client.
    greatest(coalesce(p_date_echeance, p_date + coalesce(v_delai, 15)) - p_date, 0),
    coalesce(p_date_echeance, p_date + coalesce(v_delai, 15)),
    p_date_prestation,
    v_numero,
    coalesce(p_notes, 'Facture émise dans Kontzo, enregistrée d''après son PDF.'),
    coalesce(p_extrait_ia, false), p_confiance,
    auth.uid(), auth.uid(), now()
  )
  returning id into v_id;

  v_piece := public.numeroter_piece(v_id);

  perform public.journaliser(
    'creation', 'pieces', v_id::text,
    jsonb_build_object(
      'resume', v_piece || ' · ' || case when p_avoir then 'avoir' else 'facture' end
                || ' Kontzo ' || v_numero || ' · ' || v_client || ' — '
                || to_char(v_ttc, 'FM999999D00') || ' € TTC',
      'champs', jsonb_build_object(
        'numero_kontzo', v_numero, 'client', v_client, 'date', p_date,
        'montant_ht', v_ht, 'montant_tva', v_tva, 'montant_ttc', v_ttc,
        'extrait_ia', coalesce(p_extrait_ia, false))));

  if p_transaction is not null then
    v_regle := public.confirmer_appariement(v_id, p_transaction, false);
  end if;

  return jsonb_build_object(
    'id', v_id, 'numero_piece', v_piece, 'tiers_id', v_tiers,
    'encaissee', p_transaction is not null);
end;
$function$;

grant execute on function public.importer_vente(text, date, text, numeric, numeric, numeric, numeric, text, date, boolean, uuid, text, boolean, numeric, date) to authenticated, service_role;
revoke execute on function public.importer_vente(text, date, text, numeric, numeric, numeric, numeric, text, date, boolean, uuid, text, boolean, numeric, date) from anon, public;

-- ------------------------------------------------------------
-- Une vente Kontzo saisie par erreur peut être annulée.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.annuler_piece(p_id uuid, p_motif text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare p record; v_liberees integer := 0;
begin
  select * into p from public.pieces where id = p_id;
  if not found then raise exception 'Pièce introuvable'; end if;

  if auth.uid() is not null
     and not public.a_permission(public.module_piece(p.nature), 'delete') then
    raise exception 'Permission insuffisante pour annuler cette pièce';
  end if;

  -- Une facture émise a été remise au client : on ne l'efface pas des
  -- comptes, on la corrige. L'avoir garde la trace de la correction.
  -- Une facture KONTZO enregistrée ici n'est qu'une écriture : la facture
  -- légale vit dans Kontzo. Une erreur de saisie s'annule (avec motif,
  -- journalisée) ; une facture à corriger se corrige dans Kontzo, par
  -- un avoir qu'on enregistre ensuite ici.
  if p.nature in ('vente','avoir') and p.etat = 'validee'
     and p.origine <> 'externe' then
    raise exception
      'Une facture émise ne s''annule pas (%). Établissez un avoir : il la corrige '
      'en gardant la trace, comme la loi l''exige.',
      coalesce(p.numero_piece, 'sans numéro');
  end if;

  if p.etat = 'annulee' then
    raise exception 'Cette pièce est déjà annulée';
  end if;
  if trim(coalesce(p_motif,'')) = '' then
    raise exception 'Un motif d''annulation est obligatoire';
  end if;

  -- Libérer les opérations bancaires : rattachée à l'écriture, puis
  -- rattachée à chaque règlement.
  if p.transaction_id is not null then
    update public.transactions_qonto
    set    statut_traitement = 'a_traiter', depense_id = null,
           rattachement_auto = false, rattache_le = null, rattache_par = null
    where  id = p.transaction_id;
    v_liberees := v_liberees + 1;
  end if;

  update public.transactions_qonto t
  set    statut_traitement = 'a_traiter', depense_id = null,
         rattachement_auto = false, rattache_le = null, rattache_par = null
  from   public.reglements r
  where  r.piece_id = p_id and r.transaction_id = t.id;

  -- Les règlements disparaissent avec l'écriture : ils n'ont plus d'objet.
  delete from public.reglements where piece_id = p_id;

  update public.pieces
  set    etat = 'annulee',
         motif_annulation = trim(p_motif),
         annule_le = now(), annule_par = auth.uid(),
         transaction_id = null,
         modifie_le = now()
  where  id = p_id;

  perform public.journaliser(
    'annulation', 'pieces', p_id::text,
    jsonb_build_object(
      'resume', coalesce(p.numero_piece,'(brouillon)') || ' annulée · '
                || p.tiers_libelle,
      'motif', p_motif,
      'operations_liberees', v_liberees
    )
  );

  return jsonb_build_object('id', p_id, 'etat', 'annulee',
                            'operations_liberees', v_liberees);
end;
$function$;
