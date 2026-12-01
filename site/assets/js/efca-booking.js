/* =============================================================================
   efca-booking.js — Réservation SANS paiement -> notifications WhatsApp + e-mail
   -----------------------------------------------------------------------------
   100 % navigateur, aucun serveur requis :
     - WhatsApp : CallMeBot (envoi vers le numéro du gérant)        -> CFG.booking.whatsapp*
     - E-mail   : FormSubmit (gratuit, sans inscription)            -> CFG.booking.email
     - (option) POST JSON vers un back Coolify pour stockage/dashboard -> CFG.booking.storeEndpoint
   Dégradation gracieuse : si un canal n'est pas configuré, il est ignoré ;
   la confirmation s'affiche quand même (la demande n'est jamais "perdue" si au
   moins un canal est actif).
   ============================================================================= */
(function () {
  "use strict";

  var CFG = (window.EFCA_CONFIG || {});
  var B = CFG.booking || {};
  var $ = function (s, r) { return (r || document).querySelector(s); };

  var form = $("#efca-booking-form");
  if (!form) { return; } // pas sur la page réservation

  var els = {
    error: $("#efca-form-error"),
    submit: $("#efca-submit"),
    stepForm: $("#efca-step-form"),
    stepSuccess: $("#efca-step-success"),
    ref: $("#efca-ref"),
    date: $("#f-date"),
    slot: $("#f-slot"),
    formule: $("#f-formule"),
    gift: $("#efca-gift-fields"),
    giftFirst: $("#f-gift-firstname"),
    giftLast: $("#f-gift-lastname"),
    payNote: $("#efca-pay-note"),
    successMsg: $("#efca-success-msg"),
    hasVoucher: $("#f-has-voucher"),
    voucherFields: $("#efca-voucher-fields"),
    voucherCheck: $("#efca-voucher-check"),
    giftCode: $("#f-gift-code"),
    giftName: $("#f-gift-name"),
    giftCodeStatus: $("#efca-gift-code-status"),
    participants: $("#f-participants")
  };

  // Racine du dashboard (https://resa.bakabi.fr) déduite de l'URL d'enregistrement.
  var API_BASE = String(B.storeEndpoint || "").replace(/\/api\/reservations\/?$/, "");

  /* ----------- capacité par créneau (5 places) -> grisage progressif dans le select
     Charge une fois au démarrage depuis l'API publique du dashboard (aucune donnée perso
     exposée : ref/date/slot/participants/status seulement). Best-effort : si l'appel
     échoue, le formulaire reste utilisable normalement (aucun blocage, comme avant).
     Deux sources d'occupation additionnées : réservations confirmées du site (somme des
     participants) + indispos manuelles du calendrier externe de l'équipe (externalBusy,
     clé "" = journée entière bloquée, comptée sur __DAY__ et appliquée à tous les
     créneaux de la date). ----------- */
  var CAPACITY_PER_SLOT = 5;
  var takenByDate = {}; // { "2026-08-25": { "10:00": 3, "__DAY__": 5 } }
  var slotOptionsHtml = els.slot ? els.slot.innerHTML : "";

  /* Le back-end contient des créneaux saisis sous des formats hétérogènes
     ("8h", "9h30", "12H30"...) en plus du format propre "HH:MM" produit par
     ce <select>. Sans normalisation, une résa confirmée en "8h" ne compte pas
     dans l'occupation de "08:00" -> capacité mal calculée. */
  function normalizeSlot(s) {
    if (!s) { return ""; }
    var m = String(s).trim().toLowerCase().replace(/h/, ":").match(/^(\d{1,2}):?(\d{0,2})/);
    if (!m) { return String(s).trim().toLowerCase(); }
    var hh = ("0" + m[1]).slice(-2);
    var mm = (m[2] ? (m[2] + "0").slice(0, 2) : "00");
    return hh + ":" + mm;
  }

  function remainingSeats(date, slot) {
    var d = takenByDate[date] || {};
    var used = (d[slot] || 0) + (d.__DAY__ || 0);
    return Math.max(0, CAPACITY_PER_SLOT - used);
  }

  function loadTakenSlots() {
    if (!B.storeEndpoint || !els.date || !els.slot) { return; }
    fetch(B.storeEndpoint, { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        takenByDate = {};

        // 1) réservations confirmées du site (somme des participants par créneau)
        var list = (data && data.reservations) || [];
        list.forEach(function (r) {
          if (r.status !== "confirmed" || !r.date || !r.slot) { return; }
          var slot = normalizeSlot(r.slot);
          if (!takenByDate[r.date]) { takenByDate[r.date] = {}; }
          var already = takenByDate[r.date][slot] || 0;
          takenByDate[r.date][slot] = already + (Number(r.participants) || 1);
        });

        // 2) indispos manuelles de l'équipe (calendrier externe, lecture seule côté serveur)
        var ext = (data && data.externalBusy) || {};
        Object.keys(ext).forEach(function (date) {
          if (!takenByDate[date]) { takenByDate[date] = {}; }
          Object.keys(ext[date]).forEach(function (slot) {
            var key = slot === "" ? "__DAY__" : normalizeSlot(slot); // "" = jour entier bloqué
            var already = takenByDate[date][key] || 0;
            takenByDate[date][key] = already + (Number(ext[date][slot]) || 0);
          });
        });

        refreshSlotOptions();
      })
      .catch(function () { /* silencieux : dégrade proprement, formulaire non bloqué */ });
  }

  function refreshSlotOptions() {
    if (!els.date || !els.slot) { return; }
    var date = els.date.value;
    var current = els.slot.value;
    els.slot.innerHTML = slotOptionsHtml;
    Array.prototype.forEach.call(els.slot.options, function (opt) {
      if (!opt.value) { return; } // option vide "Choisir un créneau"
      var left = remainingSeats(date, opt.value);
      if (left <= 0) {
        opt.disabled = true;
        opt.textContent = opt.value + " — complet";
      } else {
        opt.textContent = opt.value + " — " + left + " place" + (left > 1 ? "s" : "") + " restante" + (left > 1 ? "s" : "");
      }
    });
    if (remainingSeats(date, current) <= 0) { els.slot.value = ""; }
  }

  if (els.date) { els.date.addEventListener("change", refreshSlotOptions); }
  loadTakenSlots();

  /* ----------- bon cadeau sur une réservation normale : numéro (208, « N°208 »…) + nom
     inscrit sur le bon. Vérif via GET /api/gifts/check?code=&name= (CORS ouvert, limité à
     10 appels / 10 min / IP) : au clic sur « Vérifier », à la sortie du champ nom, ou juste
     avant l'envoi — jamais à chaque frappe. Simple affichage : le serveur revérifie tout au
     POST. On n'annonce « 0 € » que sur une réponse valid:true. ----------- */
  var codeChecks = {};   // { "208|dupont": {valid, formule, sessionsRemaining, expiresAt, reason} | "pending" }

  // Même normalisation que le dashboard : anciens codes EFCA-BC-… gardés, sinon chiffres seuls.
  function currentCode() {
    if (!voucherOn() || !els.giftCode) { return ""; }
    var s = els.giftCode.value.trim().toUpperCase();
    return /^EFCA-BC-/.test(s) ? s.replace(/\s+/g, "") : s.replace(/\D/g, "");
  }
  function currentName() {
    return (voucherOn() && els.giftName) ? els.giftName.value.trim() : "";
  }
  function voucherOn() { return !!(els.hasVoucher && els.hasVoucher.checked); }
  function codeKey() {
    var n = currentName().normalize ? currentName().normalize("NFD").replace(/[̀-ͯ]/g, "") : currentName();
    return currentCode() + "|" + n.toLowerCase().replace(/[^a-z]/g, "");
  }
  function codeResult() {
    var c = codeChecks[codeKey()];
    return (c && c !== "pending") ? c : null;
  }
  function fmtDateFr(iso) {
    try { return new Date(iso).toLocaleDateString("fr-FR"); } catch (e) { return ""; }
  }
  function setCodeStatus(text, kind) {
    var el = els.giftCodeStatus;
    if (!el) { return; }
    el.hidden = !text;
    el.textContent = text || "";
    el.style.color = kind === "ok" ? "#1a7f37" : kind === "ko" ? "#c0392b" : "var(--efca-color-text-muted)";
  }
  function renderCodeStatus() {
    var c = (currentCode() && currentName()) ? codeChecks[codeKey()] : null;
    if (c === "pending") { setCodeStatus("Vérification du bon…"); }
    else if (!c) { setCodeStatus(""); }
    else if (c.valid) {
      var n = Number(c.sessionsRemaining) || 0;
      setCodeStatus("✓ Bon valide : " + c.formule + " — " + n + " session" + (n > 1 ? "s" : "") + " restante" + (n > 1 ? "s" : "")
        + (c.expiresAt ? ", valable jusqu'au " + fmtDateFr(c.expiresAt) : "")
        + ". 0 € — réglé par bon cadeau.", "ok");
    } else if (c.unreachable) {
      setCodeStatus(c.reason, "");
    } else {
      setCodeStatus("✗ Bon refusé : " + (c.reason || "bon invalide") + ".", "ko");
    }
    refreshPayNote();
  }
  // Renvoie une promesse résolue une fois le verdict connu (ou tout de suite s'il l'est déjà).
  function checkCode() {
    var code = currentCode(), name = currentName(), key = codeKey();
    var known = codeChecks[key];
    if (!API_BASE || !code || !name || known === "pending" || (known && !known.unreachable)) {
      renderCodeStatus();
      return Promise.resolve();
    }
    codeChecks[key] = "pending";
    renderCodeStatus();
    return fetch(API_BASE + "/api/gifts/check?code=" + encodeURIComponent(code) + "&name=" + encodeURIComponent(name), { cache: "no-store" })
      .then(function (r) {
        if (r.status === 429) { throw { rateLimited: true }; }
        return r.json();
      })
      .then(function (data) { codeChecks[key] = data || { valid: false, reason: "réponse vide" }; })
      .catch(function (e) {
        // Pas de verdict : on ne bloque pas, le serveur tranchera à l'envoi. Marqué
        // « unreachable » pour pouvoir revérifier plus tard.
        codeChecks[key] = {
          valid: false, unreachable: true,
          reason: e && e.rateLimited
            ? "Trop de vérifications, réessayez dans quelques minutes (le bon sera de toute façon vérifié à l'envoi)."
            : "Vérification impossible pour le moment : le bon sera vérifié à l'envoi."
        };
      })
      .then(renderCodeStatus);
  }
  if (els.hasVoucher) {
    els.hasVoucher.addEventListener("change", function () {
      if (els.voucherFields) { els.voucherFields.hidden = !voucherOn(); }
      renderCodeStatus();
    });
  }
  if (els.voucherCheck) {
    els.voucherCheck.addEventListener("click", function () {
      if (!currentCode() || !currentName()) { setCodeStatus("Indiquez le numéro du bon et le nom inscrit dessus.", "ko"); return; }
      checkCode();
    });
  }
  // Saisie : on efface l'ancien verdict affiché, sans appeler l'API.
  [els.giftCode, els.giftName].forEach(function (el) {
    if (el) { el.addEventListener("input", renderCodeStatus); }
  });
  if (els.giftName) { els.giftName.addEventListener("blur", checkCode); }

  /* ----------- mode « Bon cadeau » : pas de date/créneau/participants, bénéficiaire à la place.
     Le client paie le montant total en ligne (SumUp, via le dashboard) ; le bon (code + PDF)
     part automatiquement par e-mail une fois le paiement validé. ----------- */
  var sessionRows = form.querySelectorAll("[data-efca-session]");
  function isGift() { return !!(els.formule && els.formule.value === "Bon cadeau"); }
  function submitLabel() { return isGift() ? "Payer mon bon cadeau" : "Envoyer ma demande de réservation"; }
  function refreshPayNote() {
    if (!els.payNote) { return; }
    var c = codeResult();
    if (isGift()) {
      els.payNote.textContent = "Paiement sécurisé par carte (SumUp) du montant total. Le bon cadeau (PDF prêt à imprimer) et son code vous sont envoyés par e-mail dès le paiement validé.";
    } else if (currentCode() && c && c.valid) {
      els.payNote.textContent = "Réservation réglée par votre bon cadeau : aucun acompte à payer.";
    } else {
      els.payNote.textContent = "Demande sans engagement — vous serez recontacté(e) pour valider la date.";
    }
  }
  function applyFormuleMode() {
    var gift = isGift();
    Array.prototype.forEach.call(sessionRows, function (row) { row.hidden = gift; });
    if (els.gift) { els.gift.hidden = !gift; }
    if (els.date) { els.date.required = !gift; }
    if (els.slot) { els.slot.required = !gift; }
    if (els.giftFirst) { els.giftFirst.required = gift; }
    if (els.giftLast) { els.giftLast.required = gift; }
    if (els.submit) { els.submit.textContent = submitLabel(); }
    refreshPayNote();
    hideError();
  }
  if (els.formule) { els.formule.addEventListener("change", applyFormuleMode); }
  applyFormuleMode();

  /* ----------- présélection depuis l'URL (accueil, page /bon-cadeau-efoil/) :
     ?offrir=<slug>  -> formule « Bon cadeau » + formule offerte
     ?formule=<slug> -> formule de réservation
     Slugs : decouverte | pack3 | pack5 | junior. Slug inconnu -> on ne change rien
     (aucune option créée, aucune valeur libre venue de l'URL). Le « change » déclenché
     rappelle applyFormuleMode (bloc cadeau, required date/créneau, libellé du bouton). ----------- */
  (function applyUrlParams() {
    var p;
    try { p = new URLSearchParams(window.location.search); } catch (e) { return; }
    var MAP = {
      "decouverte": "Découverte — 1 h — 150 €",
      "pack3": "Pack 3 sessions — 360 €",
      "pack5": "Pack 5 sessions — 500 €",
      "junior": "Moins de 15 ans — 120 €"
    };
    function pick(sel, val) {
      if (!sel || !val || !sel.options) { return false; }
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === val) { sel.selectedIndex = i; return true; }
      }
      return false;
    }
    function fire(el) {
      var ev;
      try { ev = new Event("change", { bubbles: true }); }
      catch (e) { ev = document.createEvent("Event"); ev.initEvent("change", true, true); }
      el.dispatchEvent(ev);
    }
    var offrir = (p.get("offrir") || "").trim().toLowerCase();
    var formule = (p.get("formule") || "").trim().toLowerCase();
    if (offrir) {
      if (pick(els.formule, "Bon cadeau")) {
        pick($("#f-gift-formule"), MAP[offrir]);
        fire(els.formule);
      }
    } else if (formule && pick(els.formule, MAP[formule])) {
      fire(els.formule);
    }
  })();

  function showError(msg) { if (els.error) { els.error.textContent = msg; els.error.hidden = false; } }
  function hideError() { if (els.error) { els.error.hidden = true; } }

  /* ----------- référence lisible : EFCA-AAMMJJ-XXXX ----------- */
  function makeRef() {
    var d = new Date();
    var p = function (n) { return ("0" + n).slice(-2); };
    var stamp = String(d.getFullYear()).slice(2) + p(d.getMonth() + 1) + p(d.getDate());
    var rnd = Math.random().toString(36).slice(2, 6).toUpperCase();
    return "EFCA-" + stamp + "-" + rnd;
  }

  /* ----------- collecte + validation ----------- */
  function collect() {
    var fd = new FormData(form);
    var gift = isGift();
    var d = {
      ref: makeRef(),
      name: (fd.get("name") || "").trim(),
      email: (fd.get("email") || "").trim(),
      phone: (fd.get("phone") || "").trim(),
      formule: fd.get("formule") || "",
      date: gift ? "" : (fd.get("date") || ""),
      slot: gift ? "" : (fd.get("slot") || ""),
      participants: gift ? 1 : Math.max(1, parseInt(fd.get("participants"), 10) || 1),
      level: gift ? "" : (fd.get("level") || ""),
      message: (fd.get("message") || "").trim(),
      cgv: !!fd.get("cgv"),                       // acceptation des CGV (case obligatoire)
      hp: (fd.get("website") || "").trim(),       // honeypot
      createdAt: new Date().toISOString()
    };
    // Champs gift* envoyés UNIQUEMENT pour un bon cadeau (contrat API dashboard).
    if (gift) {
      d.giftFormule = (fd.get("giftFormule") || "").trim();
      d.giftBeneficiaryFirstName = (fd.get("giftBeneficiaryFirstName") || "").trim();
      d.giftBeneficiaryLastName = (fd.get("giftBeneficiaryLastName") || "").trim();
      d.giftMessage = (fd.get("giftMessage") || "").trim();
    } else if (voucherOn()) {
      // réservation réglée par un bon (revérifié côté serveur)
      d.giftCode = currentCode();
      d.giftName = currentName();
    }
    return d;
  }

  function validate(d) {
    if (d.hp) { return "spam"; } // honeypot rempli -> bot
    if (!d.name) { return "Indiquez votre nom complet."; }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email)) { return "Indiquez un e-mail valide."; }
    if (!d.phone || d.phone.replace(/\D/g, "").length < 8) { return "Indiquez un téléphone valide."; }
    if (d.formule === "Bon cadeau") {
      if (!d.giftFormule) { return "Choisissez la formule offerte."; }
      if (!d.giftBeneficiaryFirstName) { return "Indiquez le prénom du bénéficiaire du bon cadeau."; }
      if (!d.giftBeneficiaryLastName) { return "Indiquez le nom du bénéficiaire du bon cadeau."; }
      if (!API_BASE) { return "Le paiement en ligne est indisponible pour le moment. Appelez-nous au 06 35 30 50 67."; }
      if (!d.cgv) { return "Vous devez accepter les conditions générales de vente."; }
      return null; // pas de date/créneau/capacité pour un bon cadeau
    }
    if (!d.date) { return "Choisissez une date."; }
    if (!d.slot) { return "Choisissez un créneau."; }
    // Re-vérifie que la capacité restante couvre le nombre de participants demandés
    // (ex. un autre client vient d'être confirmé sur ce créneau pendant que ce visiteur
    // remplissait, ou il ne reste pas assez de places pour tout le groupe).
    var left = remainingSeats(d.date, d.slot);
    if (left < d.participants) {
      return "Il ne reste que " + left + " place(s) sur ce créneau pour " + d.participants + " participant(s). Merci de choisir un autre créneau ou de réduire le nombre de participants.";
    }
    // Code de bon : on bloque seulement sur un refus explicite du dashboard ; sans verdict
    // (réseau, limite d'appels), on laisse passer et le serveur tranche.
    if (voucherOn()) {
      if (!d.giftCode) { return "Indiquez le numéro de votre bon cadeau (ou décochez « J'ai un bon cadeau »)."; }
      if (!d.giftName) { return "Indiquez le nom inscrit sur le bon cadeau."; }
      var c = codeResult();
      if (c && !c.valid && !c.unreachable) { return "Bon cadeau refusé : " + (c.reason || "bon invalide") + ". Corrigez-le ou décochez « J'ai un bon cadeau »."; }
      if (c && c.valid && Number(c.sessionsRemaining) < d.participants) {
        return "Votre bon ne couvre que " + c.sessionsRemaining + " session(s) pour " + d.participants + " participant(s). Réduisez le nombre de participants ou décochez « J'ai un bon cadeau ».";
      }
    }
    // Le formulaire est en novalidate : l'attribut `required` de la case ne bloque rien.
    if (!d.cgv) { return "Vous devez accepter les conditions générales de vente."; }
    return null;
  }

  /* ----------- message texte commun (personnalisable via CFG.booking.whatsappTemplate) ----------- */
  function fillTemplate(tpl, d) {
    return tpl.replace(/\{(\w+)\}/g, function (_, k) { return (d[k] != null ? String(d[k]) : ""); });
  }
  function textMessage(d) {
    if (d.formule === "Bon cadeau") {
      return "🎁 Nouvelle commande de BON CADEAU\n"
        + "Réf : " + d.ref + "\n"
        + "Acheteur : " + d.name + " — " + d.phone + " — " + d.email + "\n"
        + "Formule offerte : " + d.giftFormule + "\n"
        + "Bénéficiaire : " + d.giftBeneficiaryFirstName + " " + d.giftBeneficiaryLastName + "\n"
        + (d.giftMessage ? ("Message sur le bon : " + d.giftMessage + "\n") : "")
        + (d.message ? ("Message : " + d.message + "\n") : "")
        + "💳 Paiement en ligne en cours (SumUp) : le bon part automatiquement une fois payé.";
    }
    var codeLine = d.giftCode ? ("🎁 Bon cadeau n° " + d.giftCode + " (nom : " + d.giftName + ")\n") : "";
    if (B.whatsappTemplate) { return fillTemplate(B.whatsappTemplate, d) + (codeLine ? "\n" + codeLine : ""); }
    return "Nouvelle réservation eFoil ✅\n"
      + codeLine
      + "Réf : " + d.ref + "\n"
      + "Nom : " + d.name + "\n"
      + "Tél : " + d.phone + "\n"
      + "Formule : " + d.formule + "\n"
      + "Date : " + d.date + " à " + d.slot + "\n"
      + "Participants : " + d.participants + " (" + d.level + ")\n"
      + (d.message ? ("Message : " + d.message + "\n") : "")
      + "CGV acceptées : " + (d.cgv ? "oui (" + d.createdAt + ")" : "non") + "\n";
  }

  /* ----------- canal 1 : WhatsApp (CallMeBot, fire-and-forget) ----------- */
  function sendWhatsApp(d) {
    if (!B.whatsappApiKey || !B.whatsappPhone) { return false; }
    var url = "https://api.callmebot.com/whatsapp.php?phone=" + encodeURIComponent(B.whatsappPhone)
      + "&text=" + encodeURIComponent(textMessage(d))
      + "&apikey=" + encodeURIComponent(B.whatsappApiKey);
    // fetch no-cors (même méthode fiable que l'enregistrement) ; fallback <img>.
    try {
      fetch(url, { mode: "no-cors", cache: "no-store" });
    } catch (e) {
      var img = new Image(); img.referrerPolicy = "no-referrer"; img.src = url;
    }
    return true;
  }

  /* ----------- canal 2 : e-mail (FormSubmit AJAX, CORS OK) ----------- */
  function sendEmail(d) {
    if (!B.email) { return Promise.resolve(false); }
    var gift = d.formule === "Bon cadeau";
    var payload = gift ? {
      _subject: "Bon cadeau eFoil — " + d.ref + " — " + d.name,
      "Référence": d.ref,
      "Type": "Commande de bon cadeau (paiement en ligne SumUp ; bon envoyé automatiquement une fois payé)",
      "Acheteur": d.name,
      "Téléphone": d.phone,
      "E-mail": d.email,
      "Formule offerte": d.giftFormule,
      "Bénéficiaire": d.giftBeneficiaryFirstName + " " + d.giftBeneficiaryLastName,
      "Message sur le bon": d.giftMessage || "—",
      "Message": d.message || "—",
    } : {
      _subject: "Réservation eFoil — " + d.ref + " — " + d.name,
      "Référence": d.ref,
      "Nom": d.name,
      "Téléphone": d.phone,
      "E-mail": d.email,
      "Formule": d.formule,
      "Date": d.date,
      "Créneau": d.slot,
      "Participants": d.participants,
      "Niveau": d.level,
      "Message": d.message || "—",
      "Bon cadeau": d.giftCode ? "n° " + d.giftCode + " — nom : " + d.giftName : "—",
      "CGV acceptées": d.cgv ? "Oui — le " + d.createdAt : "Non",
      _template: "table"
    };
    return fetch("https://formsubmit.co/ajax/" + encodeURIComponent(B.email), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.ok; }).catch(function () { return false; });
  }

  /* ----------- canal 3 (option) : stockage back Coolify pour le dashboard ----------- */
  function sendStore(d) {
    if (!B.storeEndpoint) { return Promise.resolve(false); }
    // text/plain => requête "simple", pas de préflight CORS. Réponse non lue.
    return fetch(B.storeEndpoint, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(d)
    }).then(function () { return true; }).catch(function () { return false; });
  }

  /* ----------- soumission ----------- */
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    hideError();
    // Bon pas encore vérifié : on vérifie d'abord (affiche « 0 € » ou la raison du refus),
    // puis on enchaîne sur l'envoi normal.
    if (!isGift() && voucherOn() && currentCode() && currentName() && !codeResult()) {
      els.submit.disabled = true; // évite un double envoi pendant la vérification
      checkCode().then(function () { els.submit.disabled = false; submitBooking(); });
      return;
    }
    submitBooking();
  });

  function submitBooking() {
    hideError();
    var d = collect();
    var err = validate(d);
    if (err === "spam") { return; }            // bot : on ne fait rien
    if (err) { showError(err); return; }

    if (!B.email && !B.whatsappApiKey && !B.storeEndpoint) {
      showError("Aucun canal de réception n'est configuré (voir reservation-backend/README.md).");
      return;
    }

    els.submit.disabled = true;
    els.submit.textContent = "Envoi en cours…";

    var okWhatsApp = sendWhatsApp(d); // synchrone (fire-and-forget)

    // Bon cadeau : enregistrement puis redirection vers le paiement SumUp du montant total.
    // On attend le POST (au plus 4 s) pour limiter la course avec /pay, qui réessaie de
    // toute façon quelques secondes côté serveur. Les notifications ne retardent pas.
    if (d.formule === "Bon cadeau") {
      // Pas de mail FormSubmit avant paiement (30/11/2026) : le dashboard prévient l'équipe au paiement.
      var timeout = new Promise(function (resolve) { setTimeout(function () { resolve(true); }, 4000); });
      Promise.race([sendStore(d), timeout]).then(function (okStore) {
        if (!okStore) {
          els.submit.disabled = false;
          els.submit.textContent = submitLabel();
          showError("L'enregistrement de la commande a échoué. Réessayez ou appelez-nous au 06 35 30 50 67.");
          return;
        }
        els.submit.textContent = "Redirection vers le paiement…";
        window.location.href = API_BASE + "/pay?ref=" + encodeURIComponent(d.ref) + "&gift=1";
      });
      return;
    }

    Promise.all([sendEmail(d), sendStore(d)]).then(function (res) {
      var okEmail = res[0], okStore = res[1];
      // succès si au moins un canal a fonctionné
      if (okWhatsApp || okEmail || okStore) {
        if (els.ref) { els.ref.textContent = d.ref; }
        var c = codeResult();
        if (d.giftCode && c && c.valid && els.successMsg) {
          els.successMsg.textContent = "Merci ! Votre réservation est réglée par votre bon cadeau : vous recevez la confirmation par e-mail.";
        }
        els.stepForm.hidden = true;
        els.stepSuccess.hidden = false;
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        els.submit.disabled = false;
        els.submit.textContent = submitLabel();
        showError("L'envoi a échoué. Réessayez ou appelez-nous au 06 35 30 50 67.");
      }
    });
  }
})();
