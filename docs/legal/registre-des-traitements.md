# Registre des activités de traitement (art. 30 RGPD)

Document interne, non publié. À tenir à jour à chaque nouvelle fonction qui touche des données personnelles, et à présenter à la CNIL si elle le demande.

- **Responsable du traitement** : __LEGAL_NAME__ (personne physique, non professionnelle), éditeur et hébergeur de Mamarmiton. Contact : __LEGAL_EMAIL__.
- **Délégué à la protection des données** : aucun (non obligatoire : ni autorité publique, ni suivi à grande échelle, ni données sensibles à grande échelle).
- **Lieu des données** : serveur personnel (NAS) au domicile de l'éditeur, en France, plus un disque USB au même endroit, et, si configurée, une copie hors site chiffrée (rclone crypt). Aucun transfert hors Union européenne.
- **Sous-traitants** : aucun. DuckDNS (DNS dynamique) et Let's Encrypt (certificat TLS) ne reçoivent ni les comptes ni les recettes ; DuckDNS reçoit l'adresse IP publique du domicile.
- **Mesures de sécurité communes** (renvoyées plus bas comme « mesures communes ») : HTTPS seul (HSTS 1 an) ; mots de passe Argon2id ; jetons de session et codes d'invitation stockés sous forme d'empreinte SHA-256 ; limitation des tentatives de connexion (5 essais / 15 min par IP et par nom) ; CSP stricte sans ressource extérieure ; écran d'administration qui n'affiche jamais le contenu des recettes, avec re-saisie du mot de passe pour les actions sensibles ; serveur sur le réseau local, un seul port exposé.

Durées appliquées automatiquement par le code : sessions 90 jours sans usage ; signalements 12 mois ; statistiques anonymes (`usage_daily`, `aisle_moves`) 25 mois ; journaux Docker en rotation par taille (12 mois au plus) ; sauvegardes : 3 jours sur le serveur, 7 quotidiennes + 8 hebdomadaires sur l'USB, 60 jours hors site.

---

## 1. Comptes et connexion

| | |
|---|---|
| Finalité | Créer un compte sur invitation, authentifier, garder la session ouverte. |
| Base légale | Contrat (art. 6.1.b) ; invitations : intérêt légitime (6.1.f) à réserver l'accès. |
| Personnes | Membres. |
| Données | Nom d'utilisateur, prénom affiché, empreinte Argon2id du mot de passe, admin oui/non, formule (base/plus), crédits IA, date de création, version et date d'acceptation des CGU ; sessions (empreinte du jeton, appareil = « Navigateur web », dates) ; invitations (empreinte, créateur, note, formule, expiration, compte qui l'a utilisée) ; liens « nouveau mot de passe » (empreinte, compte, admin qui l'a créé, expiration). |
| Destinataires | Le membre ; les autres membres voient nom d'utilisateur et prénom (`GET /users`, pour choisir avec qui partager) ; l'administrateur (écran admin). |
| Durée | Jusqu'à suppression du compte ; sessions 90 jours sans usage ; invitations expirées non utilisées effacées au nettoyage ; liens « nouveau mot de passe » effacés dès qu'ils servent, sont remplacés ou expirent (24 h par défaut). |
| Sécurité | Mesures communes. |

## 2. Recettes, photos et partage

| | |
|---|---|
| Finalité | Conserver le carnet, synchroniser les appareils, partager avec les membres choisis, créditer l'auteur. |
| Base légale | Contrat. |
| Personnes | Membres ; éventuellement les personnes visibles sur les photos. |
| Données | Contenu des recettes (texte libre, notes, source), photos (réencodées, EXIF/GPS supprimés, nom d'origine non gardé), partages (qui, quel niveau), crédit (`author_name`, gardé sur les variantes après suppression du compte). |
| Destinataires | Le membre et les personnes avec qui il partage ; accès technique de l'administrateur-hébergeur (pas via l'écran admin). |
| Durée | Jusqu'à suppression par le membre ou du compte ; copies de sauvegarde ≤ 2 mois. |
| Sécurité | Mesures communes ; limites de taille (15 Mo par photo, 20 photos par recette, 2 Go par compte). |

## 3. Usage personnel : favoris, recettes masquées, compteur « faite N fois », liste de courses

| | |
|---|---|
| Finalité | Rendre ces fonctions sur tous les appareils du membre. |
| Base légale | Contrat. |
| Personnes | Membres. |
| Données | Favoris, recettes masquées, dates de préparation (`cooks`), liste de courses (JSON). |
| Destinataires | Le membre seul. |
| Durée | Jusqu'à effacement par le membre ou suppression du compte. |
| Sécurité | Mesures communes. |

## 4. Import automatique de recettes

| | |
|---|---|
| Finalité | Transformer une photo, un PDF, un texte ou une page web en recette. |
| Base légale | Contrat. |
| Personnes | Membres. |
| Données | Fichiers envoyés (traités en mémoire, OCR Tesseract + modèle local, non conservés) ; adresse web à importer (le serveur la consulte lui-même ; seul le nom du site est journalisé) ; compteur mensuel d'usage IA. |
| Destinataires | Aucun ; le site importé voit l'IP du serveur. |
| Durée | Fichiers : le temps de l'analyse. Compteur IA : jusqu'à suppression du compte. |
| Sécurité | Mesures communes ; limites (30 Mo, 40 imports par membre et par jour) ; protection SSRF (adresses privées refusées). |

## 5. Signalements de problème

| | |
|---|---|
| Finalité | Corriger les problèmes, répondre aux membres, recevoir les signalements de contenu (DSA art. 16). |
| Base légale | Intérêt légitime (6.1.f) ; obligation légale pour le traitement des notifications de contenu illicite. |
| Personnes | Membres (et personnes extérieures qui écrivent par e-mail). |
| Données | Compte, date, message, catégorie, chaîne user-agent, version du client, journal d'erreurs optionnel (secrets masqués). |
| Destinataires | Administrateur. |
| Durée | 12 mois (purge automatique) ou suppression du compte. E-mails : à supprimer à la clôture du dossier, au plus tard 12 mois. |
| Sécurité | Mesures communes ; 10 signalements par membre et par jour. |

## 6. Statistiques d'utilisation anonymes

| | |
|---|---|
| Finalité | Savoir quelles fonctions servent ; améliorer le classement automatique des rayons. |
| Base légale | Intérêt légitime ; traceur exempté de consentement (mesure d'audience CNIL : usage exclusif de l'éditeur, chiffres anonymes, pas de croisement, pas de transmission, pas de suivi inter-sites, 25 mois). |
| Personnes | Membres qui n'ont pas coupé l'option (« Mon compte »). |
| Données | Nombre d'utilisations par jour et par fonction, type de client (web/desktop/other) ; corrections de rayon (mot de l'ingrédient, rayon automatique, rayon choisi, jour). Aucun identifiant de compte stocké (le compte sert seulement à authentifier l'envoi et à limiter son débit, en mémoire). |
| Destinataires | Administrateur (page « Utilisation »). |
| Durée | 25 mois (purge automatique). Côté navigateur : effacés après envoi, 90 jours au plus. |
| Sécurité | Mesures communes. |

## 7. Journaux techniques et sécurité

| | |
|---|---|
| Finalité | Sécurité, détection d'abus et de pannes. |
| Base légale | Intérêt légitime (sécurité). |
| Personnes | Toute personne qui visite le site. |
| Données | Journaux Caddy et Uvicorn : IP, date/heure, méthode et chemin, code de réponse, user-agent ; journal applicatif (identifiant de compte et tailles lors des imports, nom de site importé, erreurs). Limiteur de connexion : IP + nom saisi, en mémoire seulement. |
| Destinataires | Administrateur. |
| Durée | Rotation par taille des journaux Docker, 12 mois au plus ; limiteur 15 minutes, perdu au redémarrage. |
| Sécurité | Mesures communes. Vérifier que Caddy ne journalise pas l'en-tête `Authorization` (voir README). |

## 8. Sauvegardes

| | |
|---|---|
| Finalité | Restaurer le service après une panne, une erreur ou une attaque. |
| Base légale | Intérêt légitime (continuité du service). |
| Personnes | Tous les membres. |
| Données | Copie complète de la base SQLite (tous les traitements ci-dessus) et des photos. |
| Destinataires | Administrateur. |
| Durée | Serveur 3 jours ; USB 7 quotidiennes + 8 hebdomadaires (≈ 2 mois) ; hors site 60 jours. |
| Sécurité | Copies serveur et USB non chiffrées (même lieu, accès physique contrôlé) ; copie hors site chiffrée (rclone crypt) si activée ; exercice de restauration. |

---

## Violations de données

Toute violation est notée ici (date, nature, données et personnes touchées, conséquences, mesures prises), même sans notification. Notification à la CNIL sous 72 h si risque pour les personnes (https://www.cnil.fr/fr/notifier-une-violation-de-donnees-personnelles) ; information des membres si risque élevé.

| Date | Nature | Données / personnes | Mesures | Notifiée ? |
|---|---|---|---|---|
| — | — | — | — | — |
