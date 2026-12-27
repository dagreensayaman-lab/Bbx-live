#!/usr/bin/env python3
"""Mesure ce qui prend de la place dans la base, à partir d'une sauvegarde Firebase. Lecture seule.

  gcloud storage cat gs://…_data.json.gz | gunzip | python3 mesure-base.py

N'affiche que des tailles et des nombres : aucun nom, code, lien ni son.
Les longs textes (audios, images, copies) sont remplacés par leur taille au fil de la lecture : peu de mémoire."""
import json, re, sys, time

LONG = 300                      # au-delà : on ne garde que la taille
JOUR = 86400000
MOTIF = re.compile(rb'[^"\\]*')


def alleger(flux, bloc=1 << 20):
    """JSON d'origine → même JSON, chaque chaîne de plus de LONG octets devenant {"§":taille}."""
    out, chaine, taille, dedans, echap = [], bytearray(), 0, False, False
    while True:
        b = flux.read(bloc)
        if not b:
            break
        i, n = 0, len(b)
        while i < n:
            if not dedans:
                j = b.find(b'"', i)
                if j < 0:
                    out.append(b[i:]); break
                out.append(b[i:j]); i = j + 1
                dedans, taille = True, 0
                chaine.clear()
                continue
            if echap:
                echap = False; taille += 1
                if taille <= LONG:
                    chaine += b[i:i + 1]
                i += 1
                continue
            j = MOTIF.match(b, i).end()
            if j > i:
                if taille <= LONG:
                    chaine += b[i:min(j, i + LONG + 1)]
                taille += j - i; i = j
                continue
            if b[i] == 0x5C:            # barre oblique inverse
                echap = True; taille += 1
                if taille <= LONG:
                    chaine += b'\\'
            else:                       # guillemet de fin
                dedans = False
                out.append(b'"' + bytes(chaine) + b'"' if taille <= LONG else b'{"\xc2\xa7":%d}' % taille)
            i += 1
    if dedans:
        raise ValueError('sauvegarde incomplète')
    return b''.join(out)


def poids(v):
    """Taille approchée en octets, comme dans la sauvegarde."""
    if isinstance(v, dict):
        if len(v) == 1 and '§' in v:
            return v['§'] + 2
        return 2 + sum(len(k) + 4 + poids(x) for k, x in v.items())
    if isinstance(v, list):
        return 2 + sum(1 + poids(x) for x in v)
    return len(json.dumps(v, ensure_ascii=False).encode())


def objets(v):
    """Tous les objets, à toute profondeur."""
    pile = [v]
    while pile:
        x = pile.pop()
        if isinstance(x, dict):
            yield x
            pile.extend(x.values())
        elif isinstance(x, list):
            pile.extend(x)


def fils(v):
    if isinstance(v, dict):
        return v
    return {str(i): x for i, x in enumerate(v) if x is not None} if isinstance(v, list) else {}


def num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else 0


def taille(n):
    return f'{n / 1e6:8.1f} Mo'.replace('.', ',')


def titre(t):
    print('\n' + t + '\n' + '-' * len(t))


def audios(base, maintenant):
    """Classe chaque audio de devoirsAudio d'après ce qui le cite."""
    A = {k: poids(v) for k, v in fils(base.get('devoirsAudio')).items()}
    proteges = {}

    def protege(i, pourquoi):
        if isinstance(i, str) and i in A:
            proteges.setdefault(i, pourquoi)

    for sons in fils(base.get('jardin')).values():
        for s in fils(sons).values():
            for h in fils(fils(s).get('hist')).values():
                protege(fils(h).get('id'), 'Jardin'); protege(fils(h).get('clip'), 'Jardin')
    for s in fils(base.get('solo')).values():
        for l in fils(fils(s).get('jaud')).values():
            for h in fils(l).values():
                protege(fils(h).get('id'), 'Jardin'); protege(fils(h).get('clip'), 'Jardin')
    # tout le reste de la base, sauf les devoirs : un audio cité ailleurs n'est jamais proposé
    for nom, v in base.items():
        if nom in ('devoirs', 'devoirsAudio', 'jardin', 'sauvegardes', 'analyse', 'hero', 'ami', 'collecte'):
            continue
        for o in objets(v):
            for x in o.values():
                protege(x, 'Cités ailleurs (niveaux, rythme ensemble, réglages)')

    groupes, faits, vus = {}, {30: 0, 90: 0}, set()

    def range_(nom, i):
        g = groupes.setdefault(nom, [0, 0]); g[0] += 1; g[1] += A[i]; vus.add(i)

    for i, p in proteges.items():
        range_(p, i)
    for l in fils(base.get('devoirs')).values():
        for i, d in fils(l).items():
            d = fils(d)
            r = d.get('retour')
            if isinstance(r, str) and r in A and r not in vus:
                range_('Retours audio du prof', r)
            if i not in A or i in vus:
                continue
            st = d.get('statut')
            isole = d.get('son') and d.get('kind') != 'pattern'
            if st == 'ok' and isole:
                range_('Sons validés avant le rangement au jardin (à garder)', i); continue
            nom = {'ok': 'Devoirs validés', 'refaire': 'Devoirs à refaire', 'cote': 'Doubles mis de côté'}.get(st, 'Devoirs pas encore écoutés')
            range_(nom, i)
            fin = num(d.get('vu')) or num(d.get('coteT'))
            if st in ('ok', 'refaire', 'cote') and fin:
                for j in faits:
                    if fin < maintenant - j * JOUR:
                        faits[j] += A[i]
    for i in A:
        if i not in vus:
            range_('Cités nulle part (à vérifier, pas à effacer)', i)
    return groupes, faits


def main(flux=None, maintenant=None):
    maintenant = maintenant or time.time() * 1000
    base = json.loads(alleger(flux or sys.stdin.buffer))
    blocs = {k: poids(v) for k, v in base.items()}
    total = sum(blocs.values())

    titre('Place prise par chaque partie')
    print(f'{taille(total)}  TOTAL')
    for k, n in sorted(blocs.items(), key=lambda x: -x[1]):
        if n >= 50000:
            print(f'{taille(n)}  {100 * n / total:3.0f} %  {k}')

    titre('Audios des devoirs et du jardin (devoirsAudio)')
    groupes, faits = audios(base, maintenant)
    for k, (n, o) in sorted(groupes.items(), key=lambda x: -x[1][1]):
        print(f'{taille(o)}  {n:5d}  {k}')
    for j, o in faits.items():
        print(f'{taille(o)}         dont corrigés depuis plus de {j} jours')

    titre('Audios des parties de jeu et de la collecte')
    jeux = {'BBX Hero (analyse)': [], 'BBX Hero (défi amis)': [], 'BBX Hero (ancien)': []}
    for nom, bloc in (('BBX Hero (analyse)', 'analyse'), ('BBX Hero (défi amis)', 'ami')):
        for x in fils(base.get(bloc)).values():
            t = fils(fils(x).get('takes'))
            for i, a in fils(fils(x).get('audio')).items():
                jeux[nom].append((poids(a), num(fils(t.get(i)).get('t'))))
    h = fils(base.get('hero'))
    for uid, l in fils(h.get('audio')).items():
        for i, a in fils(l).items():
            jeux['BBX Hero (ancien)'].append((poids(a), num(fils(fils(fils(h.get('takes')).get(uid)).get(i)).get('t'))))
    col = fils(base.get('collecte'))
    jeux['Collecte'] = [(poids(a), num(fils(fils(fils(col.get('prises')).get(s)).get(i)).get('t')))
                        for s, l in fils(col.get('audio')).items() for i, a in fils(l).items()]
    for k, l in jeux.items():
        if l:
            vieux = sum(o for o, t in l if t and t < maintenant - 30 * JOUR)
            print(f'{taille(sum(o for o, _ in l))}  {len(l):5d}  {k}, dont {taille(vieux).strip()} de plus de 30 jours')

    titre('Copies quotidiennes gardées dans la base')
    j = fils(fils(base.get('sauvegardes')).get('j'))
    print(f'{taille(sum(map(poids, j.values())))}  {len(j):5d}  copies')
    print('\nRien n\'a été modifié.')


if __name__ == '__main__':
    main()
