#!/usr/bin/env bash
# Mesure la place prise dans la base, depuis la dernière sauvegarde Firebase. À lancer dans Google Cloud Shell. Lecture seule.
set -euo pipefail
P=bbx-live
echo "Recherche de la dernière sauvegarde…"
F=""
for B in $(gcloud storage buckets list --project="$P" --format='value(storage_url)'); do
  L=$( (gcloud storage ls "${B%/}/**" 2>/dev/null || true) | grep -E '_data\.json(\.gz)?$' || true)
  [ -n "$L" ] && F=$(printf '%s\n%s\n' "$F" "$L" | grep . | awk -F/ '{print $NF"\t"$0}' | sort | tail -1 | cut -f2)
done
if [ -z "$F" ]; then echo "Pas encore de sauvegarde. Réessaie demain, après la première copie automatique."; exit 1; fi
echo "Lecture (1 à 3 minutes)…"
S=$(mktemp); trap 'rm -f "$S"' EXIT
curl -fsSL "https://raw.githubusercontent.com/dagreensayaman-lab/bbx-live/${REF:-main}/outils/mesure-base.py" -o "$S"
# gzip -dcf laisse passer tel quel un fichier déjà décompressé
gcloud storage cat "$F" | gzip -dcf | python3 "$S"
