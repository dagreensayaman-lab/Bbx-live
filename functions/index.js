/* Achats du site Lyrebird (WooCommerce) → cours ajoutés à l'élève dans Classroom.

   WooCommerce appelle cette fonction à chaque commande modifiée (webhook « Commande mise à jour », signé).
   Le nombre de cours vient de l'UGS (SKU) du produit : CLASSROOM-4 = 4 cours, RETOURS-5 = 5 retours du prof en plus
   ABO-1 = 1 mois d'accès à tous les cours (abonnement) : chaque paiement prolonge d'un mois.
   (une fin libre est permise : CLASSROOM-4-FEVRIER). Tout autre produit est ignoré et rien n'en est gardé.

   Base (nœud crm : lisible et modifiable seulement par le responsable) :
     crm/achats/secret, debut          réglés par l'appli (carte « Achats Lyrebird »)
     crm/achats/vu                     dernier appel valable reçu du site
     crm/achats/commandes/{id}         { num, mail, k, nom, produits, c, r, m, t, statut, raison, code, credite, rembourse }
                                       statut : attente (pas encore d'espace avec ce mail) | choix (Marc décide) | ok
     crm/achats/attente/{mailKey}/{id} commandes à reprendre quand ce mail ouvre un espace
     eleves/{code}/achats/{id}         { c, r, m, t } écrit en même temps que les crédits : une commande ne compte qu'une fois */
const crypto = require('crypto');
const { initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');

initializeApp({ databaseURL:process.env.DB_URL || 'https://bbx-live-default-rtdb.europe-west1.firebasedatabase.app' });
const ref = p => getDatabase().ref(p);
const ACH = 'crm/achats';
const PAYEE = ['processing', 'completed'], ANNULEE = ['refunded', 'cancelled'];

const mailNorm = v => String(v || '').trim().toLowerCase();
const emailKey = m => m.replace(/\./g, ',');
const keyOk = k => !!k && k.length <= 100 && !/[.#$/[\]\x00-\x1f\x7f]/.test(k);

function lireProduits(items){
  const out = { c:0, r:0, m:0, produits:[] };
  for(const it of Array.isArray(items) ? items : []){
    const m = /^(CLASSROOM|RETOURS|ABO)-(\d{1,3})(?:-.*)?$/i.exec(String((it && it.sku) || '').trim()); if(!m) continue;
    const n = +m[2] * Math.max(0, Math.floor(+it.quantity || 0)); if(!n) continue;
    out[{ CLASSROOM:'c', RETOURS:'r', ABO:'m' }[m[1].toUpperCase()]] += n;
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

// Cherche l'élève d'une commande et ajoute ses cours ; sinon la laisse en attente ou au choix du responsable
async function traiter(id, plusieurs){
  const a = (await ref(`${ACH}/commandes/${id}`).once('value')).val();
  if(!a || a.statut === 'ok' || a.rembourse) return;
  const codes = keyOk(a.k) ? Object.keys((await ref('mails/' + a.k).once('value')).val() || {}) : [];
  const L = [];
  for(const code of codes){ const e = (await ref('eleves/' + code).once('value')).val(); if(e && !e.archive && !e.moi) L.push([code, e]); }
  if(!L.length) return; // reste en attente
  const [code, e] = L[0];
  const raison = L.length > 1 ? 'plusieurs'                                              // frères et sœurs avec le même mail
    : plusieurs ? 'commandes'                                                            // plusieurs commandes attendaient ce mail
    : (a.c || a.m) && e.credits == null && e.type !== 'essai' ? 'illimite'                        // un pack lui retirerait l'illimité
    : e.actif === false && e.raison !== 'pack' ? 'desactive' : null;
  if(!raison) await ref('eleves/' + code).transaction(x => crediter(x, id, a));
  await ref().update(raison
    ? { [`${ACH}/commandes/${id}/statut`]:'choix', [`${ACH}/commandes/${id}/raison`]:raison, [`${ACH}/attente/${a.k}/${id}`]:null }
    : { [`${ACH}/commandes/${id}/statut`]:'ok', [`${ACH}/commandes/${id}/code`]:code, [`${ACH}/commandes/${id}/credite`]:Date.now(), [`${ACH}/attente/${a.k}/${id}`]:null });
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
    produits:pr.produits.join(' + ').slice(0, 200), c:pr.c, r:pr.r, m:pr.m, t:paye, statut:'attente' });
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
    if(req.method !== 'POST') return res.status(200).send('Classroom : ok');
    const raw = req.rawBody || Buffer.alloc(0), sig = req.get('x-wc-webhook-signature');
    if(!sig){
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
