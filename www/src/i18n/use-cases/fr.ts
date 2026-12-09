import type { UseCaseTranslations } from "./types";

const translations: UseCaseTranslations = {
  title: "Cas d’usage de Gitea Mirror",
  description:
    "Des guides pas à pas pour sauvegarder et migrer des dépôts avec Gitea Mirror : sources GitHub, GitLab et Codeberg, Helm, Proxmox, Unraid et l’API.",
  groups: {
    "Backing up": "Sauvegarder",
    "Other sources and destinations": "Autres sources et destinations",
    "Moving to your own server": "Passer à votre propre serveur",
    "Installing and running": "Installer et faire tourner",
  },
  cases: {
    "backup-github-repositories": {
      title: "Sauvegarder des dépôts GitHub",
      summary:
        "Mettez en miroir vos dépôts GitHub dans un Gitea auto-hébergé, en continu, pour que vos projets perso restent à l’abri même quand GitHub a un raté.",
      painPoint:
        "Les adeptes du homelab dépendent de la disponibilité de GitHub mais veulent des sauvegardes locales qui conservent l’historique, les métadonnées et les fichiers LFS.",
      outcome:
        "Des synchronisations automatiques capturent tout l’historique des dépôts, les métadonnées et les fichiers, pour que vous ayez toujours une copie locale à jour.",
      tags: ["Redondance", "Synchronisation continue", "Homelab"],
    },
    "deploy-with-helm-chart": {
      title: "Déployer avec le chart Helm",
      summary:
        "Installez le projet sur Kubernetes en quelques commandes avec le chart Helm maintenu, et gardez votre miroir de sauvegarde en marche.",
      painPoint:
        "Les auto-hébergeurs veulent des sauvegardes Git reproductibles sans écrire des manifestes à la main pour chaque cluster ou chaque mise à jour.",
      outcome:
        "Des valeurs Helm versionnées capturent la configuration de sauvegarde, ce qui rend les redéploiements et les mises à jour rapides, scriptables et peu risqués.",
      tags: ["Kubernetes", "Helm", "Homelab"],
    },
    "proxmox-lxc-homelab": {
      title: "Lancer sur un LXC Proxmox",
      summary:
        "Exécutez le script Proxmox VE en une ligne pour lancer gitea-mirror dans un conteneur LXC préréglé pour les sauvegardes de votre lab.",
      painPoint:
        "Les utilisateurs de Proxmox veulent une sauvegarde Git reproductible sans câbler à la main conteneurs, volumes et services.",
      outcome:
        "Le script communautaire crée le conteneur, installe Bun et met en place la persistance : la mise en miroir fonctionne quelques minutes après le démarrage.",
      tags: ["Proxmox", "Automatisation", "Homelab"],
    },
    "sync-github-to-self-hosted-gitea": {
      title: "Synchroniser GitHub avec un Gitea auto-hébergé",
      summary:
        "Faites tourner des miroirs en continu pour que le Gitea de votre homelab reste aligné sur GitHub, sans pull manuel.",
      painPoint:
        "Les bricoleurs veulent garder un Gitea local synchronisé, mais les tâches cron `git pull --mirror` cassent sur les métadonnées et les nouveaux dépôts.",
      outcome:
        "Gitea Mirror découvre automatiquement les dépôts, synchronise les métadonnées et respecte les intervalles, pour que votre copie locale corresponde à l’amont toutes les heures.",
      tags: ["Synchronisation continue", "Auto-hébergé", "Homelab"],
    },
    "preserve-github-history": {
      title: "Préserver l’historique GitHub pour toujours",
      summary:
        "Archivez l’historique des commits, les tickets et les publications dans Gitea pour que vos projets perso survivent à la suppression d’un compte ou d’un dépôt.",
      painPoint:
        "Les archivistes du homelab craignent qu’un changement chez un service SaaS efface des années de travail, mais les exports manuels oublient les métadonnées et les fichiers LFS.",
      outcome:
        "Des miroirs planifiés capturent tout l’historique avec des instantanés des métadonnées, ce qui vous donne une archive hors ligne que vous contrôlez.",
      tags: ["Archivage", "Métadonnées", "Homelab"],
    },
    "github-backup-automation": {
      title: "Automatiser les sauvegardes GitHub",
      summary:
        "Remplacez les scripts fragiles par des planifications fondées sur des règles, des contrôles de santé et des alertes qui gardent vos sauvegardes Git fiables.",
      painPoint:
        "Les tâches cron et les scripts shell échouent en silence et vous laissent des miroirs périmés au moment où vous avez le plus besoin d’une restauration.",
      outcome:
        "Gitea Mirror suit l’état des synchronisations, retente les échecs et expose des endpoints de santé, pour que vous puissiez faire confiance à chaque fenêtre de sauvegarde.",
      tags: ["Automatisation", "Observabilité", "Homelab"],
    },
    "starred-repos-collection": {
      title: "Constituer une collection de dépôts étoilés",
      summary:
        "Mettez en miroir les projets GitHub que vous avez étoilés dans votre propre bibliothèque Gitea, pour que vos favoris restent consultables même quand l’amont disparaît.",
      painPoint:
        "Les curateurs étoilent des dizaines de dépôts mais les perdent quand leurs propriétaires les suppriment ou les renomment, et il n’en existe aucune copie hors ligne.",
      outcome:
        "Le collecteur d’étoiles range chaque étoile dans une organisation Gitea dédiée, métadonnées intactes, pour bricoler sur le long terme.",
      tags: ["Curation", "Automatisation", "Homelab"],
    },
    "vendor-lock-in-prevention": {
      title: "Rester prêt à quitter GitHub",
      summary:
        "Gardez un miroir toujours à jour pour pouvoir passer de GitHub à des outils auto-hébergés dès que les règles changent.",
      painPoint:
        "Les développeurs indépendants s’inquiètent des tarifs, des changements d’authentification ou des conditions d’utilisation, mais n’ont pas de solution de repli active vers laquelle basculer immédiatement.",
      outcome:
        "Avec des miroirs continus, vous pouvez basculer le DNS vers Gitea, continuer à travailler en local et évaluer d’autres solutions sans interruption de service.",
      tags: ["Indépendance", "Continuité", "Homelab"],
    },
    "migrate-github-to-gitea": {
      title: "Migrer de GitHub vers Gitea",
      summary:
        "Déplacez dépôts, tickets, PR, publications et wikis vers un Gitea auto-hébergé en faisant tourner les deux plateformes en parallèle jusqu’à ce que la bascule tienne.",
      painPoint:
        "Les migrations en une seule fois copient le code et perdent tout le reste, si bien que les équipes reviennent vers GitHub en quelques semaines.",
      outcome:
        "Un miroir mis à jour en continu transporte tout le projet, et vous ne changez la plateforme par défaut que lorsque les lectures et la CI vivent déjà sur Gitea.",
      tags: ["Migration", "Auto-hébergé", "Métadonnées"],
    },
    "mirror-git-lfs-repositories": {
      title: "Mettre en miroir des dépôts Git LFS",
      summary:
        "Emportez les objets LFS avec vos miroirs, et désactivez LFS par dépôt quand un stockage LFS cassé bloque toute la migration.",
      painPoint:
        "Un seul dépôt avec des objets LFS manquants fait échouer toute sa migration Gitea, et un interrupteur LFS global impose un choix tout ou rien.",
      outcome:
        "Les surcharges par dépôt mettent le contenu LFS en miroir là où cela fonctionne et l’ignorent ailleurs, pour qu’aucun dépôt ne reste sur le carreau.",
      tags: ["Git LFS", "Surcharges", "Dépannage"],
    },
    "github-api-rate-limits": {
      title: "Survivre aux limites de débit de l’API GitHub",
      summary:
        "Comprendre ce que le budget de 5 000 requêtes par heure signifie pour la mise en miroir, et pourquoi les requêtes conditionnelles rendent les synchronisations fréquentes presque gratuites.",
      painPoint:
        "Des synchronisations riches en métadonnées sur des centaines de dépôts peuvent épuiser le budget horaire de l’API et bloquer les outils de mise en miroir naïfs.",
      outcome:
        "Les requêtes conditionnelles basées sur les ETag transforment les réponses inchangées en 304 gratuits : le coût d’une synchronisation suit ce qui a changé, pas la fréquence de vos vérifications.",
      tags: ["API GitHub", "Performances", "Planification"],
    },
    "mirror-github-issues-pull-requests": {
      title: "Mettre en miroir les tickets et les pull requests",
      summary:
        "Emportez dans Gitea les fils de tickets, les discussions de revue, les publications et les wikis, convertis honnêtement là où les plateformes diffèrent.",
      painPoint:
        "Les clones conservent les commits mais perdent l’historique des tickets et des PR, là où se trouve la vraie connaissance du projet.",
      outcome:
        "Les tickets arrivent comme des tickets Gitea natifs et les PR deviennent des enregistrements étiquetés et consultables, avec les commits et le statut de fusion intacts.",
      tags: ["Métadonnées", "Tickets", "Pull requests"],
    },
    "unraid-github-backup": {
      title: "Sauvegarde GitHub sur Unraid",
      summary:
        "Installez le modèle Unraid, pointez-le vers le conteneur Gitea que vous faites déjà tourner, et intégrez les sauvegardes GitHub à votre routine appdata.",
      painPoint:
        "Les utilisateurs d’Unraid ont le matériel et un Gitea qui tourne, mais câbler des sauvegardes GitHub à la main implique des scripts et des tâches cron.",
      outcome:
        "Le modèle ne demande qu’un port et un dossier appdata, et le conteneur génère ses propres secrets : des sauvegardes planifiées, avec découverte automatique, tournent sur le NAS que vous gérez déjà.",
      tags: ["Unraid", "Docker", "Homelab"],
    },
    "mirror-gitlab-to-gitea": {
      title: "Mettre en miroir des projets GitLab vers Gitea",
      summary:
        "Pointez la source vers gitlab.com ou votre propre GitLab et gardez projets, groupes et sous-groupes en miroir dans Gitea selon une planification.",
      painPoint:
        "Les projets hébergés sur GitLab étaient hors de portée d’un outil qui ne parlait que GitHub, et les miroirs pull créés à la main ne remarquent pas les nouveaux projets.",
      outcome:
        "Les projets GitLab sont découverts via l’API, mis en miroir avec branches, tags, wiki et LFS, et synchronisés comme n’importe quel dépôt GitHub.",
      tags: ["GitLab", "Sources"],
    },
    "backup-codeberg-forgejo-repositories": {
      title: "Sauvegarder des dépôts Codeberg et Forgejo",
      summary:
        "Utilisez une instance Gitea ou Forgejo, Codeberg compris, comme source, et Forgejo comme destination à part entière pour l’autre sens.",
      painPoint:
        "Le code hébergé sur Codeberg ou sur un second Gitea n’avait pas sa place dans une routine de sauvegarde limitée à GitHub, et Forgejo devait se faire passer pour Gitea.",
      outcome:
        "N’importe quel hôte Gitea ou Forgejo peut être la source, Forgejo est une destination à part entière, et chaque ligne se souvient de l’endroit où elle a été mise en miroir.",
      tags: ["Codeberg", "Forgejo"],
    },
    "mirror-to-github-or-gitlab": {
      title: "Mettre en miroir des dépôts vers GitHub ou GitLab",
      summary:
        "Faites de GitHub ou GitLab la destination (bêta) : le moteur de push garde un clone nu et pousse branches et tags avec force et prune à chaque synchronisation.",
      painPoint:
        "GitHub n’a pas d’API de miroir pull et GitLab réserve la sienne à une offre payante : avoir une copie sur un service hébergé voulait dire scripts et cron.",
      outcome:
        "Les dépôts sont créés sur la cible, écrasés à chaque synchronisation pour correspondre à la source, et archivés ou supprimés par le nettoyage via l’API de l’hôte.",
      tags: ["Moteur de push", "GitHub", "GitLab"],
    },
    "automate-mirrors-with-the-api": {
      title: "Automatiser les miroirs avec l’API",
      summary:
        "Créez une clé d’API, ajoutez un dépôt et lancez une mise en miroir depuis un script ou une tâche de CI, puis suivez le statut sans ouvrir le tableau de bord.",
      painPoint:
        "Les nouveaux dépôts attendaient le prochain import planifié, et les pipelines n’avaient aucun moyen de demander au miroir de rattraper son retard.",
      outcome:
        "Une clé dans l’en-tête x-api-key pilote chaque endpoint qu’utilise l’interface, avec expiration et révocation depuis la page des paramètres.",
      tags: ["API", "CI/CD", "Automatisation"],
    },
    "adopt-existing-gitea-mirrors": {
      title: "Reprendre des miroirs Gitea existants",
      summary:
        "La réconciliation compare Gitea avec la base de données, adopte les miroirs créés à la main ou par un ancien outil, et réinitialise les lignes dont le miroir a disparu.",
      painPoint:
        "Un miroir sans ligne dans la base est invisible pour la synchronisation et le nettoyage, et une base restaurée liste des dépôts qui existent déjà.",
      outcome:
        "Une simulation répartit la destination en quatre groupes, et les deux corrections facultatives remettent lignes et miroirs en accord sans rien supprimer.",
      tags: ["Réconciliation", "Récupération", "Maintenance"],
    },
    "control-release-asset-storage": {
      title: "Maîtriser le stockage des fichiers de publication",
      summary:
        "Gardez les notes de chaque publication en miroir mais n’envoyez les binaires que pour les plus récentes, globalement ou par organisation et par dépôt.",
      painPoint:
        "Un projet qui publie des builds pour cinq plateformes toutes les deux semaines transforme un miroir de publications en gigaoctets d’installeurs que personne ne lancera.",
      outcome:
        "Deux limites indépendantes décident combien de publications existent sur Gitea et combien d’entre elles portent des fichiers, et une option facultative supprime aussi les pièces jointes des plus anciennes.",
      tags: ["Publications", "Stockage", "Surcharges"],
    },
  },
  text: {
    Guides: "Guides",
    "Walkthroughs for the jobs people use Gitea Mirror for. Each one says what to set up and what to expect, including the limits. For every setting, see the documentation.":
      "Des guides pas à pas pour les tâches que l’on confie à Gitea Mirror. Chacun indique ce qu’il faut configurer et à quoi s’attendre, limites comprises. Pour chaque paramètre, consultez la [documentation](/docs/).",
    "Missing a guide for your setup? Ask in the discussions or open a pull request.":
      "Il manque un guide pour votre installation ? [Demandez dans les discussions](https://github.com/RayLabsHQ/gitea-mirror/discussions) ou ouvrez une pull request.",
  },
};

export default translations;
