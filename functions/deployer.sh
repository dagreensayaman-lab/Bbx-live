#!/usr/bin/env bash
# Met en ligne la fonction des achats Lyrebird. À lancer dans Google Cloud Shell, connecté avec le compte du projet Firebase.
set -euo pipefail
P=bbx-live; R=europe-west1; SA=classroom-achats@$P.iam.gserviceaccount.com
cd "$(dirname "$0")"
gcloud config set project $P --quiet
echo "1/3 Activation des services Google…"
gcloud services enable cloudfunctions.googleapis.com run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firebasedatabase.googleapis.com iam.googleapis.com
echo "2/3 Comptes de service (un pour lire et écrire la base, un pour la mise en ligne)…"
compte(){ # nom, titre, rôle
  gcloud iam service-accounts describe "$1@$P.iam.gserviceaccount.com" >/dev/null 2>&1 || { gcloud iam service-accounts create "$1" --display-name="$2"; sleep 15; }
  gcloud projects add-iam-policy-binding $P --member="serviceAccount:$1@$P.iam.gserviceaccount.com" --role="$3" --condition=None >/dev/null
}
compte classroom-achats "Classroom achats Lyrebird" roles/firebasedatabase.admin
compte classroom-build "Classroom mise en ligne" roles/cloudbuild.builds.builder
sleep 20 # le temps que les droits soient pris en compte
echo "3/3 Mise en ligne (2 à 4 minutes)…"
gcloud functions deploy achatsLyrebird --gen2 --runtime=nodejs22 --region=$R --source=. --entry-point=achatsLyrebird \
  --trigger-http --allow-unauthenticated --service-account=$SA \
  --build-service-account=projects/$P/serviceAccounts/classroom-build@$P.iam.gserviceaccount.com --memory=256Mi --max-instances=3 --timeout=60s --quiet
echo; curl -fsS https://$R-$P.cloudfunctions.net/achatsLyrebird && echo " : la fonction répond, c'est bon."
