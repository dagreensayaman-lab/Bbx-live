/* Achats du site Lyrebird (WooCommerce) → cours ajoutés à l'élève dans Classroom.

   WooCommerce appelle cette fonction à chaque commande modifiée (webhook « Commande mise à jour », signé).
   Le nombre de cours vient de l'UGS (SKU) du produit : CLASSROOM-4 = 4 cours, RETOURS-5 = 5 retours du prof en plus
   ABO-1 = 1 mois d'accès à tous les cours (abonnement) : chaque paiement prolonge d'un mois.
   (une fin libre est permise : CLASSROOM-4-FEVRIER). Tout autre produit est ignoré et rien n'en est gardé.

   Base (nœud crm : lisible et modifiable seulement par le responsable) :
     crm/achats/secret, debut          réglés par l'appli (carte « Achats Lyrebird »)
     crm/achats/vu                     dernier appel valable reçu du site
     crm/achats/commandes/{id}         { num, mail, k, nom, produits, ugs, c, r, m, t, statut, raison, code, classe, credite, rembourse }
                                       statut : attente (pas encore d'espace avec ce mail) | choix (Marc décide) | ok
     crm/achats/attente/{mailKey}/{id} commandes à reprendre quand ce mail ouvre un espace
     crm/achats/classes/{UGS}          classe où ranger l'élève qui achète ce produit (réglé par l'appli)
     crm/achats/espaces/{mailKey}      { code, id, t } espace créé par l'achat (évite deux espaces si deux commandes arrivent ensemble)
     eleves/{code}/achats/{id}         { c, r, m, t } écrit en même temps que les crédits : une commande ne compte qu'une fois

   Mail inconnu : l'espace de l'élève est créé tout de suite, avec ses cours (eleves/{code}/aCompleter). À sa première visite,
   l'élève complète son nom, sa date de naissance et l'accord d'un parent (envoyés ici par l'appli, « completer »). */
const crypto = require('crypto');
const { initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');

initializeApp({ databaseURL:process.env.DB_URL || 'https://bbx-live-default-rtdb.europe-west1.firebasedatabase.app' });
const ref = p => getDatabase().ref(p);
const ACH = 'crm/achats', ADMIN = 'dagreensayaman@gmail,com';
const PAYEE = ['processing', 'completed'], ANNULEE = ['refunded', 'cancelled'];

const mailNorm = v => String(v || '').trim().toLowerCase();
const emailKey = m => m.replace(/\./g, ',');
const keyOk = k => !!k && k.length <= 100 && !/[.#$/[\]\x00-\x1f\x7f]/.test(k);

function lireProduits(items){
  const out = { c:0, r:0, m:0, produits:[], ugs:[] };
  for(const it of Array.isArray(items) ? items : []){
    const m = /^(CLASSROOM|RETOURS|ABO)-(\d{1,3})(?:-.*)?$/i.exec(String((it && it.sku) || '').trim()); if(!m) continue;
    const n = +m[2] * Math.max(0, Math.floor(+it.quantity || 0)); if(!n) continue;
    out[{ CLASSROOM:'c', RETOURS:'r', ABO:'m' }[m[1].toUpperCase()]] += n;
    out.ugs.push(m[0].toUpperCase().slice(0, 60));
    out.produits.push(String(it.name || it.sku).slice(0, 80));
  }
  return out;
}

function signatureOk(raw, sig, secret){
  const a = Buffer.from(crypto.createHmac('sha256', secret).update(raw).digest('base64')), b = Buffer.from(String(sig || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Abonnement : même calcul que moisPlus() et prolonger() dans index.html. Un paiement en retard de moins de 5 jours
// prolonge depuis la fin du mois précédent ; au-delà, le nouveau mois part du jour du paiement.
const ABO_GRACE = 5 * 864e5;
function moisPlus(t, n){ const d = new Date(t), j = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); d.setUTCDate(Math.min(j, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())); return d.getTime(); }
const prolonger = (abo, n, paye) => moisPlus(abo && paye < abo + ABO_GRACE ? abo : paye, n);

// Même calcul que achCrediter() dans index.html
function crediter(e, id, a){
  if(!e || (e.achats && e.achats[id])) return e;
  if(a.c || a.m){
    e.credits = Math.max(0, +e.credits || 0) + (a.c || 0); if(a.m) e.abo = prolonger(e.abo, a.m, a.t || Date.now()); e.actif = true; delete e.raison; delete e.finPack;
    if(e.type === 'essai'){ e.type = 'payant'; e.convertiLe = Date.now(); e.relance = { ...(e.relance || {}), statut:'converti' }; if(e.niveau === 'Essai') e.niveau = 'Débutant'; }
  }
  if(a.r) e.retoursPlus = Math.max(0, +e.retoursPlus || 0) + a.r;
  e.achats = { ...(e.achats || {}), [id]:{ c:a.c || null, r:a.r || null, m:a.m || null, t:Date.now() } };
  return e;
}

const choix = (id, a, raison) => ref().update({ [`${ACH}/commandes/${id}/statut`]:'choix', [`${ACH}/commandes/${id}/raison`]:raison, [`${ACH}/attente/${a.k}/${id}`]:null });
async function marquerOk(id, a, code){
  let classe = null; try{ classe = await classer(code, a); }catch(e){ console.error('classe', e); } // les cours sont déjà ajoutés : Marc range l'élève lui-même
  await ref().update({ [`${ACH}/commandes/${id}/statut`]:'ok', [`${ACH}/commandes/${id}/code`]:code, [`${ACH}/commandes/${id}/classe`]:classe, [`${ACH}/commandes/${id}/credite`]:Date.now(), [`${ACH}/attente/${a.k}/${id}`]:null });
}
// Classe réglée pour ce produit. Un élève qui a déjà une classe (hors cours d'essai) y reste : même calcul que achClasser() dans index.html
async function classer(code, a){
  const conf = (await ref(`${ACH}/classes`).once('value')).val() || {}, c = (a.ugs || [a.m ? 'ABO-1' : 'CLASSROOM-' + a.c]).map(u => keyOk(u) && conf[u]).find(Boolean); if(!c) return null;
  const C = (await ref('classes').once('value')).val() || {}, k = C[c]; if(!k) return null;
  const mine = Object.keys((await ref(`eleves/${code}/classes`).once('value')).val() || {}); if(mine.some(x => C[x] && !C[x].essai)) return null;
  await ref(`eleves/${code}/classes/${c}`).set(true);
  // le prof de la classe (et ses remplaçants) voit l'élève tout de suite ; l'appli du responsable tient ensuite cet index à jour
  for(const p of [k.prof, ...Object.keys(k.co || {})]) if(p && p !== ADMIN) await ref(`acces/${p}/${code}`).transaction(x => x || c);
  return c;
}

// Même format que genCode() dans index.html
function genCode(){ const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return Array.from(crypto.randomBytes(7), x => A[x % A.length]).join(''); }
const creable = async a => keyOk(a.k) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.mail) && !(await ref('profs/' + a.k).once('value')).exists();
async function creer(id, a){
  // deux commandes en même temps, ou une reprise après une coupure : toujours le même espace
  const r = await ref(`${ACH}/espaces/${a.k}`).transaction(x => x && (x.id === id || Date.now() - x.t < 120e3) ? undefined : { code:genCode(), id, t:Date.now() });
  const code = r.snapshot.val().code;
  await ref('eleves/' + code).transaction(x => crediter(x || { nom:(a.nom || 'Élève').slice(0, 30), actif:true, cree:Date.now(), credits:0, inscritSeul:Date.now(), inscritPar:a.k, aCompleter:true }, id, a));
  await ref().update({ [`mails/${a.k}/${code}`]:true, [`mailDe/${code}/${a.k}`]:a.mail });
  return code;
}

// Première visite d'un élève inscrit par son achat : il complète sa fiche, une seule fois. Son code personnel fait foi,
// comme pour ouvrir son espace.
const txt = (v, n) => String(v == null ? '' : v).replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function ageDe(naiss){
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(naiss), d = m && new Date(naiss + 'T00:00:00Z'); if(!d || isNaN(d) || d.toISOString().slice(0, 10) !== naiss) return -1;
  const n = new Date(); return n.getUTCFullYear() - +m[1] - (n.getUTCMonth() + 1 < +m[2] || (n.getUTCMonth() + 1 === +m[2] && n.getUTCDate() < +m[3]) ? 1 : 0);
}
async function completer(f){
  const code = String(f.code || ''); if(!/^[A-Z0-9]{7}$/.test(code)) return 'refus';
  const nom = txt(f.nom, 30), naiss = String(f.naiss || ''), age = ageDe(naiss), parent = txt(f.parentContact, 80), tel = txt(f.tel, 30), mineur = age < 16;
  if(nom.length < 2 || !(age >= 5 && age <= 99) || (mineur && (f.parentOk !== true || parent.length < 5))) return 'incomplet';
  let fait = false;
  await ref('eleves/' + code).transaction(e => {
    fait = false; if(!e || !e.aCompleter) return e;
    fait = true; delete e.aCompleter;
    Object.assign(e, { nom, naiss, age, naissPar:'eleve', langue:['fr', 'en', 'ja'].includes(f.langue) ? f.langue : 'fr', tz:txt(f.tz, 40) || null, parentOk:mineur ? true : null,
      inscription:(mineur && parent) || tel ? { parentContact:mineur ? parent : null, tel:tel || null } : null });
    return e;
  });
  return fait ? 'ok' : 'deja';
}

// Cherche l'élève d'une commande et ajoute ses cours ; sinon la laisse en attente ou au choix du responsable
async function traiter(id, plusieurs){
  const a = (await ref(`${ACH}/commandes/${id}`).once('value')).val();
  if(!a || a.statut === 'ok' || a.rembourse || a.vu) return;
  const codes = keyOk(a.k) ? Object.keys((await ref('mails/' + a.k).once('value')).val() || {}) : [];
  const L = []; let prof = false, archive = false;
  for(const code of codes){ const e = (await ref('eleves/' + code).once('value')).val(); if(!e) continue; if(e.moi) prof = true; else if(e.archive) archive = true; else L.push([code, e]); }
  if(!L.length){
    if(archive) return choix(id, a, 'archive'); // ancien élève qui revient : pas de deuxième espace
    if(prof || (!a.c && !a.m) || !(await creable(a))) return; // reste en attente
    return marquerOk(id, a, await creer(id, a));
  }
  const [code, e] = L[0];
  const raison = L.length > 1 ? 'plusieurs'                                              // frères et sœurs avec le même mail
    : plusieurs ? 'commandes'                                                            // plusieurs commandes attendaient ce mail
    : (a.c || a.m) && e.credits == null && e.type !== 'essai' ? 'illimite'                        // un pack lui retirerait l'illimité
    : e.actif === false && e.raison !== 'pack' ? 'desactive' : null;
  if(!raison) await ref('eleves/' + code).transaction(x => crediter(x, id, a));
  return raison ? choix(id, a, raison) : marquerOk(id, a, code);
}

async function commande(o){
  const id = String(o.id || ''); if(!/^\d{1,18}$/.test(id)) return 'ignoree';
  const p = `${ACH}/commandes/${id}`;
  if(ANNULEE.includes(o.status)){
    const a = (await ref(p).once('value')).val(); if(!a || a.rembourse) return 'ignoree';
    const up = { [`${p}/rembourse`]:Date.now() }; if(keyOk(a.k)) up[`${ACH}/attente/${a.k}/${id}`] = null;
    await ref().update(up); return 'remboursee';
  }
  if(!PAYEE.includes(o.status)) return 'ignoree';
  const pr = lireProduits(o.line_items); if(!pr.c && !pr.r && !pr.m) return 'ignoree';
  // commandes d'avant le branchement : déjà ajoutées à la main
  const debut = +(await ref(`${ACH}/debut`).once('value')).val() || 0, d = o.date_paid_gmt || o.date_created_gmt;
  const paye = d ? Date.parse(String(d).replace(/Z?$/, 'Z')) : Date.now(); if(paye < debut) return 'ancienne';
  const b = o.billing || {}, mail = mailNorm(b.email).slice(0, 100), k = emailKey(mail);
  const r = await ref(p).transaction(x => x ? undefined : { num:String(o.number || id).slice(0, 30), mail, k, nom:`${b.first_name || ''} ${b.last_name || ''}`.trim().slice(0, 60),
    produits:pr.produits.join(' + ').slice(0, 200), ugs:pr.ugs, c:pr.c, r:pr.r, m:pr.m, t:paye, statut:'attente' });
  const a = r.snapshot.val();
  if(a.statut !== 'attente') return 'deja';
  // l'attente est notée AVANT de chercher l'élève : s'il s'inscrit au même moment, un des deux côtés le trouve
  if(keyOk(k)) await ref(`${ACH}/attente/${k}/${id}`).set(true);
  await traiter(id); return 'recue';
}

// Un mail vient d'être relié à un espace (appel de l'appli) : on reprend ses commandes en attente.
// Sans danger sans connexion : ça ne fait que relancer des commandes déjà payées et vérifiées.
async function reprise(k){
  if(!keyOk(k)) return;
  const ids = Object.keys((await ref(`${ACH}/attente/${k}`).once('value')).val() || {});
  for(const id of ids) await traiter(id, ids.length > 1);
}

exports.achatsLyrebird = async (req, res) => {
  try{
    res.set('Access-Control-Allow-Origin', '*'); // l'appli lit la réponse de « completer »
    if(req.method !== 'POST') return res.status(200).send('Classroom : ok');
    const raw = req.rawBody || Buffer.alloc(0), sig = req.get('x-wc-webhook-signature');
    if(!sig){
      if(raw.length < 2000 && raw.subarray(0, 10).toString() === 'completer=') return res.status(200).send(await completer(JSON.parse(raw.subarray(10).toString('utf8'))));
      const m = /^mail=([^\s]{3,300})$/.exec(raw.toString('utf8').slice(0, 400));
      if(m) await reprise(emailKey(mailNorm(decodeURIComponent(m[1]))));
      return res.status(200).send('ok'); // aussi l'essai envoyé par WooCommerce à la création du webhook (webhook_id=…)
    }
    const secret = (await ref(`${ACH}/secret`).once('value')).val();
    if(!secret || !signatureOk(raw, sig, secret)) return res.status(401).send('signature');
    await ref(`${ACH}/vu`).set(Date.now());
    if(!/^order\./.test(req.get('x-wc-webhook-topic') || '')) return res.status(200).send('ignoree');
    return res.status(200).send(await commande(JSON.parse(raw.toString('utf8'))));
  }catch(e){ console.error('achats', e); return res.status(500).send('erreur'); }
};
Object.assign(exports.achatsLyrebird, { lireProduits, crediter, prolonger });
