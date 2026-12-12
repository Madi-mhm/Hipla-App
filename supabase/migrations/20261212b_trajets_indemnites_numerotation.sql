-- ============================================================
-- 20261212b — TRAJETS : INDEMNITÉS PAR VÉHICULE, NUMÉROTATION, DOUBLONS
--
-- 1. Un trajet sait désormais quelle écriture l'a indemnisé
--    (deplacements.indemnite_id). Avant, la seule date faisait foi :
--    l'écriture de Mahdi du 06 au 08/10 (KM-2026-0036) « couvrait »
--    aussi les deux trajets de Sabir du 08/10, jamais indemnisés.
--
-- 2. Le barème s'applique PAR VÉHICULE. Le cumul annuel additionnait
--    les kilomètres des deux associés : passé 5 000 km à deux, chacun
--    aurait été indemnisé au coefficient réduit de la 2e tranche.
--    Sans effet sur le passé : 4 374 km à deux, tout est en 1re tranche.
--    Une constatation crée maintenant une écriture par véhicule.
--
-- 3. Les trajets ont leur propre numérotation, TRJ-AAAA-NNNN. Ils
--    partageaient le compteur « KM » avec les écritures d'indemnités,
--    d'où des numéros qui se suivaient mal des deux côtés. Les 27
--    trajets existants sont renumérotés dans l'ordre chronologique ;
--    la correspondance ancien → nouveau est inscrite au journal d'audit.
--    Les écritures KM-… gardent leur numéro (pièces comptables).
--
-- 4. Un trajet identique (même véhicule, jour, départ, arrivée, km,
--    aller-retour et motif) est refusé. Le doublon du 08/10
--    (Sabir, 300 rue de la Chavanne) est annulé, motif à l'appui.
-- ============================================================

-- ---------- 1. Le lien trajet → écriture ----------
alter table public.deplacements
  add column if not exists indemnite_id uuid
  references public.pieces(id) on delete set null;
create index if not exists deplacements_indemnite_idx on public.deplacements (indemnite_id);

CREATE OR REPLACE FUNCTION public.trajet_indemnise(p_piece uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  -- Une écriture annulée n'indemnise plus rien : le trajet redevient
  -- à constater.
  select p_piece is not null and exists (
    select 1 from public.pieces where id = p_piece and nature = 'km' and etat <> 'annulee');
$function$;

CREATE OR REPLACE FUNCTION public.associe_du_vehicule(p_vehicule uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  -- Le propriétaire du véhicule : c'est lui qui en supporte l'usure.
  select lower(trim(a.identifiant))
  from   public.vehicules v
  join   public.associes a on lower(v.proprietaire_nom) like '%' || lower(a.nom) || '%'
  where  v.id = p_vehicule
  limit  1;
$function$;

-- Reprise : chaque trajet indemnisé est relié à l'écriture de SON
-- associé dont la période couvre sa date.
update public.deplacements d
set    indemnite_id = p.id
from   public.pieces p
where  d.statut = 'validee' and d.indemnite_id is null
  and  p.nature = 'km' and p.etat <> 'annulee'
  and  d.date_trajet between p.periode_debut and p.periode_fin
  and  p.paye_par = public.associe_du_vehicule(d.vehicule_id);

-- ---------- 2. Constatation par véhicule ----------
CREATE OR REPLACE FUNCTION public.constater_indemnites_km(p_debut date, p_fin date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_annee      integer := extract(year from p_fin)::integer;
  veh          record;
  v_nb         integer;
  v_km_periode numeric;
  v_km_avant   numeric;
  v_km_apres   numeric;
  v_coef_avant numeric; v_forf_avant numeric;
  v_coef_apres numeric; v_forf_apres numeric;
  v_avant      numeric;
  v_apres      numeric;
  v_indemnite  numeric;
  v_majore     boolean;
  v_associe    text;
  v_cat        uuid;
  v_compte     text;
  v_id         uuid;
  v_piece      text;
  v_pieces     jsonb := '[]'::jsonb;
  v_motifs     text[] := array[]::text[];
begin
  if auth.uid() is not null and not public.a_permission('depenses','validate') then
    raise exception 'Permission insuffisante';
  end if;
  if p_fin < p_debut then
    raise exception 'La fin de période précède son début';
  end if;
  -- Le barème est annuel : une période à cheval sur deux années ferait
  -- consommer des trajets sans les indemniser.
  if extract(year from p_debut) <> extract(year from p_fin) then
    raise exception
      'Une période d''indemnités ne peut pas franchir le 31 décembre : le '
      'barème est annuel. Constatez décembre, puis janvier.';
  end if;

  select id, compte into v_cat, v_compte
  from   public.categories where actif and libelle ilike '%kilom%' limit 1;

  -- Une écriture par véhicule : le barème dépend de sa puissance et du
  -- cumul de CE véhicule sur l'année, pas de celui de la société.
  for veh in
    select v.id, v.cv_fiscaux, v.motorisation, v.libelle
    from   public.vehicules v
    where  exists (select 1 from public.deplacements d
                   where d.vehicule_id = v.id and d.statut = 'validee'
                     and d.date_trajet between p_debut and p_fin
                     and not public.trajet_indemnise(d.indemnite_id))
    order  by v.libelle
  loop
    select count(*), coalesce(sum(public.km_effectifs(d)), 0)
    into   v_nb, v_km_periode
    from   public.deplacements d
    where  d.vehicule_id = veh.id and d.statut = 'validee'
      and  d.date_trajet between p_debut and p_fin
      and  not public.trajet_indemnise(d.indemnite_id);

    -- Le cumul déjà indemnisé de ce véhicule dans l'année : la
    -- nouvelle écriture vaut la différence entre le barème appliqué au
    -- cumul après et au cumul avant.
    select coalesce(sum(public.km_effectifs(d)), 0) into v_km_avant
    from   public.deplacements d
    where  d.vehicule_id = veh.id and d.statut = 'validee'
      and  extract(year from d.date_trajet) = v_annee
      and  public.trajet_indemnise(d.indemnite_id);

    v_km_apres := v_km_avant + v_km_periode;

    if veh.cv_fiscaux is null then
      v_motifs := v_motifs || (veh.libelle || ' : puissance fiscale non renseignée');
      continue;
    end if;

    v_associe := public.associe_du_vehicule(veh.id);
    if v_associe is null then
      v_motifs := v_motifs || (veh.libelle || ' : propriétaire non relié à un associé '
                               || '(Réglages → Véhicules)');
      continue;
    end if;

    v_coef_avant := null; v_forf_avant := null;
    select coefficient, forfait into v_coef_avant, v_forf_avant
    from   public.bareme_km
    where  annee = v_annee and veh.cv_fiscaux between cv_min and cv_max
      and  v_km_avant >= km_min and (km_max is null or v_km_avant <= km_max)
    limit  1;

    v_coef_apres := null; v_forf_apres := null;
    select coefficient, forfait into v_coef_apres, v_forf_apres
    from   public.bareme_km
    where  annee = v_annee and veh.cv_fiscaux between cv_min and cv_max
      and  v_km_apres >= km_min and (km_max is null or v_km_apres <= km_max)
    limit  1;

    if v_coef_apres is null then
      v_motifs := v_motifs || ('Barème ' || v_annee || ' introuvable pour '
                               || veh.cv_fiscaux || ' CV');
      continue;
    end if;

    v_avant := case when v_km_avant = 0 then 0
                    else round(v_km_avant * coalesce(v_coef_avant, 0)
                               + coalesce(v_forf_avant, 0), 2) end;
    v_apres := round(v_km_apres * v_coef_apres + v_forf_apres, 2);
    v_indemnite := round(v_apres - v_avant, 2);

    -- Majoration de 20 % pour un véhicule électrique.
    v_majore := veh.motorisation = 'electrique';
    if v_majore then v_indemnite := round(v_indemnite * 1.20, 2); end if;

    if v_indemnite <= 0 then
      v_motifs := v_motifs || (veh.libelle || ' : indemnité nulle');
      continue;
    end if;

    insert into public.pieces (
      nature, sens, origine, date_piece,
      tiers_libelle, objet, categorie_id, compte,
      montant_ht, taux_tva, montant_tva, montant_ttc,
      tva_comptable, type_operation, regime_tva,
      etat, moyen_paiement, paye_par,
      attendu_en_banque, periode_debut, periode_fin,
      notes, cree_par, valide_par, valide_le
    ) values (
      'km', 'debit', 'deplacements', p_fin,
      'Indemnités kilométriques',
      'Barème kilométrique — ' || to_char(v_km_periode, 'FM999990D0') || ' km'
        || case when v_majore then ' · majoration électrique 20 %' else '' end,
      v_cat, coalesce(v_compte, '6251'),
      v_indemnite, 0, 0, v_indemnite,
      0, 'service', 'hors_champ',
      'validee', 'avance_associe', v_associe,
      false, p_debut, p_fin,
      v_nb || ' trajets · ' || veh.libelle || ' · cumul annuel du véhicule porté de '
        || to_char(v_km_avant, 'FM999990D0') || ' à '
        || to_char(v_km_apres, 'FM999990D0') || ' km'
        || ' · bénéficiaire ' || public.nom_associe(v_associe),
      auth.uid(), auth.uid(), now()
    )
    returning id into v_id;

    v_piece := public.numeroter_piece(v_id);

    update public.deplacements d
    set    indemnite_id = v_id
    where  d.vehicule_id = veh.id and d.statut = 'validee'
      and  d.date_trajet between p_debut and p_fin
      and  not public.trajet_indemnise(d.indemnite_id);

    insert into public.reglements (piece_id, date_reglement, montant, moyen, cree_par)
    values (v_id, p_fin, v_indemnite, 'avance_associe', auth.uid());

    perform public.journaliser(
      'creation', 'pieces', v_id::text,
      jsonb_build_object(
        'resume', v_piece || ' · indemnités kilométriques — '
                  || to_char(v_indemnite, 'FM999999D00') || ' € · '
                  || public.nom_associe(v_associe),
        'champs', jsonb_build_object(
          'trajets', v_nb, 'km_periode', v_km_periode, 'vehicule', veh.libelle,
          'cumul_avant', v_km_avant, 'cumul_apres', v_km_apres,
          'associe', v_associe, 'majoration_electrique', v_majore,
          'periode', p_debut || ' → ' || p_fin)));

    v_pieces := v_pieces || jsonb_build_object(
      'id', v_id, 'numero_piece', v_piece, 'associe', v_associe,
      'vehicule', veh.libelle, 'trajets', v_nb, 'km_periode', v_km_periode,
      'cumul_annuel', v_km_apres, 'indemnite', v_indemnite);
  end loop;

  if jsonb_array_length(v_pieces) = 0 then
    return jsonb_build_object('constate', false,
      'motif', coalesce(array_to_string(v_motifs, ' · '),
                        'Aucun trajet validé et non encore indemnisé sur cette période.'));
  end if;

  -- Les champs d'une seule écriture restent en tête de la réponse :
  -- l'écran les lit tels quels.
  return jsonb_build_object(
    'constate', true,
    'pieces', v_pieces,
    'numero_piece', (select string_agg(x->>'numero_piece', ', ') from jsonb_array_elements(v_pieces) x),
    'trajets', (select sum((x->>'trajets')::int) from jsonb_array_elements(v_pieces) x),
    'km_periode', (select sum((x->>'km_periode')::numeric) from jsonb_array_elements(v_pieces) x),
    'indemnite', (select sum((x->>'indemnite')::numeric) from jsonb_array_elements(v_pieces) x),
    'avertissements', to_jsonb(v_motifs));
end;
$function$;

-- ---------- Annulation d'un trajet ----------
CREATE OR REPLACE FUNCTION public.annuler_trajet(p_id uuid, p_motif text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d       public.deplacements%rowtype;
  v_piece text;
begin
  if auth.uid() is not null and not public.a_permission('depenses','validate') then
    raise exception 'Permission insuffisante';
  end if;

  select * into d from public.deplacements where id = p_id for update;
  if not found then raise exception 'Trajet introuvable'; end if;
  if d.statut = 'annulee' then raise exception 'Ce trajet est déjà annulé'; end if;
  if d.statut <> 'validee' then
    raise exception 'Seul un trajet validé s''annule ; un trajet en attente se rejette.';
  end if;
  if trim(coalesce(p_motif, '')) = '' then
    raise exception 'Un motif d''annulation est obligatoire';
  end if;

  -- Déjà indemnisé : l'écriture qui le porte doit être annulée d'abord.
  -- Un trajet non indemnisé n'entre dans le cumul d'aucune écriture :
  -- il s'annule librement.
  if public.trajet_indemnise(d.indemnite_id) then
    select numero_piece into v_piece from public.pieces where id = d.indemnite_id;
    raise exception
      'Ce trajet est déjà indemnisé par l''écriture %. Annulez d''abord cette '
      'écriture (Dépenses), puis le trajet.', v_piece;
  end if;

  update public.deplacements
  set    statut = 'annulee', motif_annulation = trim(p_motif),
         annule_le = now(), annule_par = auth.uid()
  where  id = p_id;

  perform public.journaliser(
    'annulation', 'deplacements', p_id::text,
    jsonb_build_object(
      'resume', coalesce(d.numero_piece, 'Trajet') || ' annulé · ' || d.depart || ' → '
                || d.arrivee || ' · ' || public.km_effectifs(d) || ' km',
      'motif', trim(p_motif)));

  return jsonb_build_object('id', p_id, 'statut', 'annulee');
end;
$function$;

CREATE OR REPLACE FUNCTION public.etat_cloture(p_exercice uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  e        record;
  v_fec    jsonb;
  v_512    numeric;
  v_qonto  numeric;
  v_n      integer;
  v_immo   integer;
  v_regist integer;
  v_dot    boolean;
  v_decl   text;
  v_inv    integer;
  v_rf     jsonb;
  v_is     numeric;
  v_etapes jsonb := '[]'::jsonb;
begin
  select * into e from public.exercices where id = p_exercice;
  if not found then raise exception 'Exercice introuvable'; end if;

  -- 1. Chaque opération bancaire a son écriture.
  select count(*) into v_n from public.transactions_qonto
  where  statut_qonto = 'completed' and statut_traitement = 'a_traiter'
    and  abs(montant) > 0.005 and date_operation between e.date_debut and e.date_fin;
  v_etapes := v_etapes || jsonb_build_object('cle', 'banque',
    'libelle', 'Opérations bancaires rattachées', 'ok', v_n = 0,
    'mesure', case when v_n = 0 then 'Toutes rattachées' else v_n || ' à traiter' end,
    'lien', '/banque');

  -- 2. La banque du journal retombe sur le relevé.
  select coalesce(sum(debit - credit), 0) into v_512
  from   public.lignes_fec(e.date_debut, e.date_fin) where compte_num like '512%';
  select coalesce(sum(case when sens = 'credit' then montant else -montant end), 0)
  into   v_qonto from public.transactions_qonto
  where  statut_qonto = 'completed' and date_operation <= e.date_fin;
  v_etapes := v_etapes || jsonb_build_object('cle', 'rapprochement',
    'libelle', 'Banque du journal = relevé Qonto', 'ok', abs(v_512 - v_qonto) < 0.005,
    'mesure', 'Journal ' || to_char(v_512, 'FM999999990D00') || ' € · relevé '
              || to_char(v_qonto, 'FM999999990D00') || ' €',
    'lien', '/banque');

  -- 3. Plus rien n'attend une décision.
  select count(*) into v_n from public.pieces
  where  etat = 'a_valider' and date_piece between e.date_debut and e.date_fin;
  v_etapes := v_etapes || jsonb_build_object('cle', 'validation',
    'libelle', 'Aucune pièce en attente de validation', 'ok', v_n = 0,
    'mesure', case when v_n = 0 then 'Rien en attente' else v_n || ' à valider' end,
    'lien', '/depenses');

  -- 4. Chaque dépense a sa facture.
  select count(*) into v_n from public.v_pieces_completes
  where  facture_manquante and date_piece between e.date_debut and e.date_fin;
  v_etapes := v_etapes || jsonb_build_object('cle', 'justificatifs',
    'libelle', 'Factures rattachées aux dépenses', 'ok', v_n = 0,
    'mesure', case when v_n = 0 then 'Toutes rattachées' else v_n || ' sans facture' end,
    'lien', '/banque/justificatifs');

  -- 5. Les trajets de l'exercice sont indemnisés.
  select count(*) into v_n from public.deplacements d
  where  d.statut in ('validee', 'en_attente') and d.date_trajet <= e.date_fin
    and  d.date_trajet >= e.date_debut
    and  not public.trajet_indemnise(d.indemnite_id);
  v_etapes := v_etapes || jsonb_build_object('cle', 'km',
    'libelle', 'Indemnités kilométriques constatées', 'ok', v_n = 0,
    'mesure', case when v_n = 0 then 'Tous les trajets indemnisés'
                   else v_n || ' trajet(s) à valider ou constater' end,
    'lien', '/deplacements');

  -- 6. Les frais de création sont repris par la société.
  select count(*) into v_n from public.pieces
  where  nature = 'creation' and etat = 'a_valider';
  v_etapes := v_etapes || jsonb_build_object('cle', 'creation',
    'libelle', 'Frais de création ratifiés', 'ok', v_n = 0,
    'mesure', case when v_n = 0 then 'Ratifiés' else v_n || ' à ratifier' end,
    'lien', '/depenses/creation');

  -- 7. Immobilisations inscrites et amorties.
  select count(*) into v_n from public.pieces p
  where  p.etat = 'validee' and public.est_immobilisation(p.compte)
    and  p.date_piece <= e.date_fin
    and  not exists (select 1 from public.immobilisations i where i.piece_id = p.id);
  select count(*) into v_regist from public.immobilisations;
  select exists (select 1 from public.pieces where nature = 'amortissement'
                 and etat <> 'annulee' and periode_fin = e.date_fin) into v_dot;
  v_etapes := v_etapes || jsonb_build_object('cle', 'immobilisations',
    'libelle', 'Immobilisations inscrites et amorties',
    'ok', v_n = 0 and (v_regist = 0 or v_dot),
    'mesure', case when v_n > 0 then v_n || ' à inscrire au registre'
                   when v_regist = 0 then 'Aucune immobilisation'
                   when v_dot then 'Dotation constatée'
                   else 'Dotation de l''exercice à constater' end,
    'lien', '/comptabilite/immobilisations');

  -- 8. Écritures de clôture : une revue, pas un compte à zéro.
  select count(*) into v_inv from public.pieces
  where  nature = 'inventaire' and origine in ('cca', 'fnp', 'pca', 'par')
    and  etat = 'validee' and date_piece = e.date_fin;
  v_etapes := v_etapes || jsonb_build_object('cle', 'inventaire',
    'libelle', 'Charges et produits rattachés au bon exercice', 'ok', null,
    'mesure', case when v_inv = 0 then 'À revoir — aucune écriture passée'
                   else v_inv || ' écriture(s) passée(s)' end,
    'lien', null);

  -- 9. Le journal s'équilibre.
  v_fec := public.controle_fec(e.date_debut, e.date_fin);
  v_etapes := v_etapes || jsonb_build_object('cle', 'equilibre',
    'libelle', 'Journal équilibré', 'ok', coalesce((v_fec->>'equilibre')::boolean, true),
    'mesure', coalesce(v_fec->>'ecart', '0') || ' € d''écart',
    'lien', '/comptabilite');

  -- 10. La TVA de l'exercice est déclarée.
  select coalesce(reference, formulaire) || ' jusqu''au ' || to_char(periode_fin, 'DD/MM/YYYY')
  into   v_decl from public.declarations_tva
  where  etat <> 'annulee' and periode_fin >= e.date_fin and periode_debut <= e.date_fin
  order  by periode_fin desc limit 1;
  v_etapes := v_etapes || jsonb_build_object('cle', 'tva',
    'libelle', 'TVA de l''exercice déclarée', 'ok', v_decl is not null,
    'mesure', coalesce(v_decl, case when e.date_fin < current_date then 'À déclarer'
                                    else 'Après la clôture' end),
    'lien', '/tva/cloture');

  -- 11. L'impôt est comptabilisé s'il est dû.
  v_rf := public.resultat_fiscal(p_exercice);
  select coalesce(sum(montant_ht), 0) into v_is from public.pieces
  where  nature = 'inventaire' and origine = 'is' and etat = 'validee'
    and  date_piece = e.date_fin;
  v_etapes := v_etapes || jsonb_build_object('cle', 'is',
    'libelle', 'Impôt sur les sociétés comptabilisé',
    'ok', abs(v_is - (v_rf->>'impot')::numeric) < 0.5,
    'mesure', case when (v_rf->>'impot')::numeric = 0 and v_is = 0 then 'Aucun impôt dû'
                   else 'Dû ' || (v_rf->>'impot') || ' € · comptabilisé '
                        || to_char(v_is, 'FM999999990') || ' €' end,
    'lien', null);

  return jsonb_build_object(
    'exercice', jsonb_build_object('id', e.id, 'debut', e.date_debut, 'fin', e.date_fin,
                                   'statut', e.statut, 'regime_tva', e.regime_tva,
                                   'cloture_le', e.cloture_le,
                                   'termine', e.date_fin < current_date),
    'etapes', v_etapes,
    'resultat', v_rf);
end;
$function$;

CREATE OR REPLACE FUNCTION public.km_a_constater()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_annee   integer := extract(year from current_date)::integer;
  v_nb      integer;
  v_km      numeric;
  v_premier date;
  v_dernier date;
  v_cumul   numeric;
  v_cv      smallint;
  v_bareme  boolean;
begin
  select count(*),
         coalesce(sum(kilometres * case when aller_retour then 2 else 1 end), 0),
         min(date_trajet), max(date_trajet)
  into   v_nb, v_km, v_premier, v_dernier
  from   public.deplacements d
  where  d.statut = 'validee'
    and  not public.trajet_indemnise(d.indemnite_id);

  -- Le cumul annuel commande la tranche : sans lui, on ne sait pas
  -- quel coefficient s'appliquera.
  select coalesce(sum(kilometres * case when aller_retour then 2 else 1 end), 0)
  into   v_cumul
  from   public.deplacements
  where  statut = 'validee' and extract(year from date_trajet) = v_annee;

  select cv_fiscaux into v_cv from public.vehicules where actif order by cree_le limit 1;

  select exists (select 1 from public.bareme_km where annee = v_annee)
  into   v_bareme;

  return jsonb_build_object(
    'trajets', v_nb,
    'kilometres', v_km,
    'premier', v_premier,
    'dernier', v_dernier,
    'cumul_annuel', v_cumul,
    'cv_fiscaux', v_cv,
    'bareme_renseigne', v_bareme,
    'annee', v_annee,
    -- En attente de validation : ils ne peuvent pas encore être
    -- indemnisés, mais il faut le dire.
    'en_attente', (select count(*) from public.deplacements
                   where statut = 'en_attente')
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.attribuer_numero_piece()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_prefixe text;
  v_date    date;
begin
  if new.numero_piece is not null then
    return new;
  end if;

  case tg_table_name
    when 'depenses'       then v_prefixe := 'ACH'; v_date := new.date_depense;
    when 'frais_creation' then v_prefixe := 'CRE'; v_date := new.date_engagement;
    -- 20261212b : les trajets ont leur propre séquence. Ils partageaient
    -- « KM » avec les écritures d'indemnités, d'où des trous dans les deux.
    when 'deplacements'   then v_prefixe := 'TRJ'; v_date := new.date_trajet;
    else return new;
  end case;

  new.numero_piece := public.numero_piece_suivant(v_prefixe, v_date);
  return new;
end;
$function$;

-- ---------- 3. Renumérotation chronologique des trajets ----------
do $$
declare
  v_map jsonb;
begin
  with o as (
    select id, numero_piece as ancien,
           'TRJ-' || extract(year from date_trajet)::int || '-'
           || lpad(row_number() over (partition by extract(year from date_trajet)
                                      order by date_trajet, cree_le, id)::text, 4, '0') as nouveau
    from   public.deplacements
  ), u as (
    update public.deplacements d set numero_piece = o.nouveau
    from o where o.id = d.id
    returning o.ancien, o.nouveau
  )
  select jsonb_object_agg(coalesce(ancien, '(sans)'), nouveau order by nouveau) into v_map from u;

  insert into public.compteurs_piece (prefixe, annee, dernier)
  select 'TRJ', extract(year from date_trajet)::smallint, count(*)
  from   public.deplacements group by 2
  on conflict (prefixe, annee) do update set dernier = excluded.dernier;

  perform public.journaliser('modification', 'deplacements', null,
    jsonb_build_object(
      'resume', 'Trajets renumérotés TRJ-AAAA-NNNN, dans l''ordre chronologique '
                || '(ils partageaient le compteur KM des indemnités)',
      'correspondance', v_map));
end $$;

-- ---------- 4. Le doublon du 08/10, puis la garde ----------
do $$
declare
  v_garde  record;
  v_double record;
begin
  select d.* into v_garde from public.deplacements d
  join public.vehicules v on v.id = d.vehicule_id
  where d.date_trajet = '2026-10-08' and d.statut = 'validee'
    and d.kilometres = 3.4 and v.proprietaire_nom ilike '%sabir%'
  order by d.cree_le, d.id limit 1;

  select d.* into v_double from public.deplacements d
  where d.vehicule_id = v_garde.vehicule_id and d.date_trajet = v_garde.date_trajet
    and d.statut = 'validee' and d.id <> v_garde.id
    and lower(trim(d.depart)) = lower(trim(v_garde.depart))
    and lower(trim(d.arrivee)) = lower(trim(v_garde.arrivee))
    and d.kilometres = v_garde.kilometres and d.aller_retour = v_garde.aller_retour
  limit 1;

  if v_double.id is null then
    raise exception 'Doublon du 08/10 introuvable : rien n''est annulé';
  end if;

  perform public.annuler_trajet(v_double.id,
    'Doublon de ' || v_garde.numero_piece || ' : même véhicule, même jour, même trajet.');
end $$;

CREATE OR REPLACE FUNCTION public.refuser_trajet_double()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_autre text;
begin
  if new.statut not in ('en_attente', 'validee') then return new; end if;

  select numero_piece into v_autre
  from   public.deplacements
  where  id <> new.id
    and  statut in ('en_attente', 'validee')
    and  vehicule_id = new.vehicule_id
    and  date_trajet = new.date_trajet
    and  lower(trim(depart))  = lower(trim(new.depart))
    and  lower(trim(arrivee)) = lower(trim(new.arrivee))
    and  kilometres = new.kilometres
    and  aller_retour = new.aller_retour
    and  lower(trim(motif)) = lower(trim(new.motif))
  limit  1;

  if found then
    raise exception
      'Ce trajet existe déjà (%) : même véhicule, même jour, même trajet et même motif. '
      'S''il a vraiment été fait deux fois, précisez-le dans le motif.',
      coalesce(v_autre, 'en attente');
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_refuser_trajet_double on public.deplacements;
CREATE TRIGGER trg_refuser_trajet_double
  BEFORE INSERT OR UPDATE OF vehicule_id, date_trajet, depart, arrivee, kilometres,
                             aller_retour, motif, statut
  ON public.deplacements FOR EACH ROW EXECUTE FUNCTION refuser_trajet_double();

grant execute on function public.trajet_indemnise(uuid) to authenticated, service_role;
grant execute on function public.associe_du_vehicule(uuid) to authenticated, service_role;
revoke execute on function public.trajet_indemnise(uuid) from anon, public;
revoke execute on function public.associe_du_vehicule(uuid) from anon, public;
revoke execute on function public.refuser_trajet_double() from anon, public;
