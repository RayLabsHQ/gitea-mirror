import type { SiteText } from './en';

const fr: SiteText = {
  meta: {
    title: 'Gitea Mirror : sauvegarde GitHub auto-hébergée vers Gitea ou Forgejo',
    description:
      'Mettez en miroir des dépôts GitHub, GitLab, Gitea, Forgejo, Gitee ou git simples dans votre propre Gitea ou Forgejo, avec les tickets, les pull requests, les publications, les wikis et LFS. Gratuit, open source, prêt pour Docker et Helm.',
    keywords:
      'sauvegarde github, sauvegarde github auto-hébergée, github vers gitea, gitlab vers gitea, gitea mirror, miroir forgejo, sauvegarde codeberg, miroir git, sauvegarde de dépôts, reprise après sinistre github, sauvegarde github docker, chart helm, git auto-hébergé',
    ogImageAlt:
      'Gitea Mirror. Vos dépôts. Sur votre serveur. Sauvegardez GitHub et GitLab dans votre propre Gitea ou Forgejo, à côté d’une capture d’écran du tableau de bord',
    featureList: [
      'Mise en miroir planifiée dans Gitea ou Forgejo',
      'Sources GitHub, GitLab, Gitea, Forgejo, Gitee (bêta) et Git URL',
      'Tickets, pull requests, publications, wikis et LFS',
      'Détection des force-push avec approbation, ou instantanés restaurables',
      'Notifications vers ntfy, Apprise, Gotify ou un webhook',
      'Miroirs push vers GitHub et GitLab (bêta)',
      'API REST, clés d’API et serveur MCP',
      'Installation avec Docker, Helm, Nix et Proxmox',
    ],
  },

  header: {
    home: 'Accueil Gitea Mirror',
    mainNav: 'Navigation principale',
    nav: {
      coverage: 'Ce qui est copié',
      install: 'Installer',
      docs: 'Docs',
      guides: 'Guides',
      compare: 'Comparer',
    },
    openMenu: 'Ouvrir le menu',
    closeMenu: 'Fermer le menu',
    installWithDocker: 'Installer avec Docker',
    language: 'Langue',
    lightMode: 'Passer en mode clair',
    darkMode: 'Passer en mode sombre',
    github: 'Gitea Mirror sur GitHub',
    githubStars: 'Gitea Mirror sur GitHub, {stars} étoiles',
  },

  footer: {
    about: 'Met en miroir les dépôts GitHub, GitLab, Gitea, Forgejo et Gitee sur un serveur Gitea ou Forgejo que vous contrôlez.',
    product: 'Produit',
    reference: 'Référence',
    project: 'Projet',
    links: {
      documentation: 'Documentation',
      quickstart: 'Démarrage rapide',
      guides: 'Guides',
      compare: 'Comparer',
      faq: 'FAQ',
      sources: 'Sources',
      destinations: 'Destinations',
      environment: 'Variables d’environnement',
      api: 'API',
      mcp: 'Serveur MCP',
      github: 'GitHub',
      releases: 'Publications',
      discussions: 'Discussions',
      issue: 'Signaler un problème',
    },
    license: '© {year} Gitea Mirror. Logiciel libre sous licence [AGPL-3.0](https://github.com/RayLabsHQ/gitea-mirror/blob/main/LICENSE).',
    madeBy: 'Réalisé par [RayLabs](https://raylabs.io)',
  },

  hero: {
    title: ['Vos dépôts.', 'Sur votre serveur.'],
    tagline: 'Sauvegardez GitHub et GitLab dans votre propre Gitea ou Forgejo.',
    lede: 'Gitea Mirror copie vos dépôts sur un serveur que vous gérez et les garde synchronisés selon une planification. Il récupère aussi les wikis et LFS, les tickets et les pull requests depuis GitHub, GitLab, Gitea et Forgejo, et les publications depuis GitHub, Gitea et Forgejo.',
    install: 'Installer avec Docker',
    github: 'Voir sur GitHub',
    license: 'Gratuit et open source sous licence AGPL-3.0.',
  },

  release: {
    latest: 'Dernière publication {tag}',
    latestAgo: 'Dernière publication {tag}, {when}',
    end: '.',
  },

  screens: {
    label: 'Pages de l’application',
    tabs: {
      dashboard: {
        label: 'Tableau de bord',
        short: 'Tableau',
        alt: 'Le tableau de bord : le nombre de dépôts en miroir, l’heure de la dernière synchronisation, les dépôts avec leur statut et l’activité récente',
      },
      repositories: {
        label: 'Dépôts',
        short: 'Dépôts',
        alt: 'La page Dépôts : chaque dépôt avec sa destination, son statut et sa dernière mise en miroir, et un bouton Synchroniser sur chaque ligne',
      },
      organizations: {
        label: 'Organisations',
        short: 'Orgs',
        alt: 'La page Organisations : chaque organisation avec son rôle, sa source, sa destination, le nombre de dépôts et l’état des miroirs',
      },
      storage: {
        label: 'Stockage',
        short: 'Stockage',
        alt: 'La page Stockage : l’espace occupé par les miroirs et ce qui le compose, et chaque dépôt avec ses tailles et une barre',
      },
      configuration: {
        label: 'Configuration',
        short: 'Config',
        alt: 'La page Configuration sur son onglet Connexions : les sources depuis lesquelles les dépôts sont importés et la connexion à Gitea',
      },
      activity: {
        label: 'Journal d’activité',
        short: 'Journal',
        alt: 'Le journal d’activité : une ligne par exécution, et une exécution ouverte avec le dépôt en échec, son erreur et un bouton pour réessayer',
      },
    },
  },

  coverage: {
    title: 'Ce qui est mis en miroir',
    lede: 'Le code est toujours copié. Le reste dépend de ce que l’API de la source propose, alors voici le détail par source.',
    pullRequests:
      '**Les pull requests arrivent sous forme de tickets.** L’API de Gitea ne peut pas importer des pull requests existantes, donc chacune devient un ticket qui indique son auteur, ses branches, ses commits et ses fichiers modifiés.',
    destinations:
      '**Destinations.** Gitea et Forgejo reçoivent des miroirs pull avec tout ce que contient le tableau. GitHub et GitLab, en bêta, ne reçoivent que les branches et les tags, écrasés à chaque synchronisation.',
    sourcesLink: 'Détails par source',
    destinationsLink: 'Destinations',
    caption: 'Ce que chaque source peut mettre en miroir',
    mirroredFrom: 'Mis en miroir depuis',
    rows: {
      code: { label: 'Code, branches et tags', detail: '' },
      wiki: { label: 'Wiki', detail: '' },
      lfs: { label: 'Objets LFS', detail: '' },
      releases: { label: 'Publications et leurs fichiers', detail: '' },
      issues: { label: 'Tickets, labels et jalons', detail: '' },
      pullRequests: { label: 'Pull requests', detail: 'copiées comme tickets' },
      organizations: { label: 'Organisations et dépôts étoilés', detail: '' },
      discovery: { label: 'Nouveaux dépôts trouvés à chaque synchronisation', detail: '' },
      forcePush: { label: 'Détection des force-push', detail: '' },
    },
    yes: 'Oui',
    no: 'Non',
    beta: 'BÊTA',
    note: 'La colonne Gitea, Forgejo couvre aussi Codeberg. Git URL désigne tout hôte que vous pouvez cloner en http(s), en bêta.',
  },

  protection: {
    title: 'Repérer l’historique réécrit avant la synchronisation',
    lede: 'Un force-push sur GitHub peut faire disparaître des commits. Un simple miroir suit le mouvement et l’ancien historique est perdu. Avant chaque synchronisation qu’il lance, Gitea Mirror compare les têtes de branche avec GitHub. Quand une branche a reculé, divergé ou disparu, il applique ce que vous avez choisi.',
    modes: {
      smart: { name: 'Intelligent', note: 'Par défaut', body: 'Enregistre le miroir actuel sous forme de bundle git, puis synchronise.' },
      block: { name: 'Bloquer et approuver', note: '', body: 'Bloque la synchronisation jusqu’à ce que vous l’approuviez ou la rejetiez.' },
      always: { name: 'Toujours sauvegarder', note: '', body: 'Prend un instantané avant chaque synchronisation, réécriture ou non. Utilise le plus d’espace disque.' },
    },
    scope:
      'Cela couvre les sources GitHub et les synchronisations lancées par Gitea Mirror. Gitea et Forgejo récupèrent aussi chaque miroir selon leur propre planification, et une réécriture qu’ils récupèrent en premier n’est pas détectée. Un réglage [désactive cette planification](/docs/force-push-protection/#turning-off-giteas-own-schedule).',
    unchecked:
      'Si la vérification ne peut pas aboutir, à cause d’une limite de débit ou d’une erreur réseau, la synchronisation a quand même lieu. [Fonctionnement de la détection](/docs/force-push-protection/)',
    alt: 'La carte Protection contre les mises à jour destructives de l’application, avec quatre choix pour les force-push sur GitHub : Désactivé, Toujours sauvegarder, Intelligent et Bloquer et approuver. Intelligent est sélectionné.',
    caption: 'Le réglage dans l’application, sous Configuration, Automatisation.',
    restore: {
      title: 'Retrouver l’ancien historique',
      body: 'Restaurez un instantané depuis l’application : ses branches et ses tags vont dans un nouveau dépôt privé, à côté du miroir. Le miroir reste tel quel, et Actions est désactivé dans le nouveau dépôt : rien de l’ancien code ne s’exécute tout seul.',
      link: '[Restaurer un instantané](/docs/force-push-protection/#restoring-a-snapshot)',
      alt: 'La fenêtre Instantanés de l’application pour un dépôt, avec quatre instantanés. Chacun indique sa date, sa taille, ses branches et tags, sa raison, et un bouton Restaurer.',
      caption: 'Les instantanés d’un dépôt, ouverts depuis son menu.',
    },
  },

  automation: {
    title: 'Reste synchronisé tout seul',
    lede: 'Configurez-le une fois. Ensuite, vous n’en entendez parler que lorsque quelque chose demande votre attention.',
    items: {
      schedule: {
        title: 'Selon une planification',
        body: 'De toutes les heures à une fois par jour, à partir d’une heure de début que vous choisissez. Gitea actualise aussi chaque miroir selon son propre intervalle.',
      },
      discovery: {
        title: 'Nouveaux dépôts inclus',
        body: 'L’import automatique trouve les nouveaux dépôts de vos sources à chaque synchronisation, et la mise en miroir automatique crée leurs miroirs.',
      },
      restart: {
        title: 'Reprend après un redémarrage',
        body: 'Les tâches interrompues par un redémarrage ou un plantage reprennent quand l’application redémarre, et une exécution manquée pendant l’arrêt a lieu à ce moment-là.',
      },
      alerts: {
        title: 'Vous prévient en cas d’échec',
        body: 'Les synchronisations échouées, et les miroirs que Gitea a cessé de mettre à jour, peuvent déclencher une alerte vers ntfy, Apprise, Gotify ou votre propre webhook.',
      },
    },
    alt: 'La carte Synchronisation automatique de l’application : une planification quotidienne à 22 h, avec l’import et la mise en miroir automatiques des nouveaux dépôts activés',
    caption: 'La synchronisation automatique, sous Configuration, Automatisation.',
  },

  cron: {
    title: 'Pourquoi pas une tâche cron avec `git clone --mirror` ?',
    lede: 'Pour quelques dépôts dont seul le code compte, un script suffit. Voici ce qu’il vous laisse à faire.',
    topic: 'Sujet',
    scriptColumn: 'Cron et `git clone --mirror`',
    appColumn: 'Gitea Mirror',
    scriptLabel: 'Script :',
    appLabel: 'Gitea Mirror :',
    rows: {
      discovery: {
        topic: 'Trouver les dépôts',
        script: 'Vous tenez la liste et ajoutez les nouveaux dépôts à la main.',
        app: 'Avec l’import automatique activé, les nouveaux dépôts de vos comptes, organisations et étoiles sont repris à chaque synchronisation.',
      },
      metadata: {
        topic: 'Tickets, pull requests, publications',
        script: 'Restent sur la source.',
        app: 'Copiés depuis GitHub. Les publications viennent aussi de Gitea et Forgejo.',
      },
      wikis: {
        topic: 'Wikis et LFS',
        script: 'Des clones séparés et des commandes en plus.',
        app: 'Mis en miroir avec le dépôt.',
      },
      history: {
        topic: 'Historique réécrit',
        script: 'L’exécution suivante écrase votre copie.',
        app: 'Vérifié sur les sources GitHub avant chaque synchronisation qu’il lance : instantané d’abord, ou synchronisation suspendue jusqu’à votre approbation.',
      },
      failures: {
        topic: 'Échecs',
        script: 'Silencieux, sauf si vous ajoutez des alertes.',
        app: 'Journalisés par dépôt, avec des alertes vers ntfy, Apprise, Gotify ou un webhook.',
      },
      browsing: {
        topic: 'Navigation',
        script: 'Un dépôt bare sur le disque.',
        app: 'L’interface web de Gitea, sa recherche et ses URL de clonage.',
      },
      credentials: {
        topic: 'Identifiants',
        script: 'Vous décidez où vivent les jetons.',
        app: 'Chiffrés au repos avec AES-256-GCM.',
      },
    },
  },

  also: {
    title: 'Aussi dans l’application',
    groups: {
      organize: 'Organiser',
      connect: 'Connecter',
      run: 'Exploiter',
    },
    items: {
      strategies: {
        title: 'Stratégies de miroir',
        body: 'Gardez les propriétaires de la source, regroupez tout dans une organisation, mettez tout sous votre propre compte, ou combinez les deux.',
      },
      storage: {
        title: 'Page Stockage',
        body: 'L’espace occupé par chaque dépôt et ses publications, mesuré pendant la synchronisation.',
      },
      cleanup: {
        title: 'Nettoyage',
        body: 'Décidez du sort des miroirs dont la source a été supprimée : les garder, les archiver ou les supprimer.',
      },
      releaseFiles: {
        title: 'Fichiers de publication maîtrisés',
        body: 'Gardez les notes de chaque publication, mais n’envoyez les fichiers que pour les plus récentes, globalement ou par dépôt.',
      },
      push: {
        title: 'Pousser vers GitHub ou GitLab',
        body: 'Gardez une deuxième copie chez un autre hébergeur. Branches et tags uniquement, en bêta.',
      },
      api: {
        title: 'API REST et clés d’API',
        body: 'Scriptez les imports, les mises en miroir et les synchronisations avec des clés en accès complet ou en lecture seule.',
      },
      mcp: {
        title: 'Serveur MCP',
        body: 'Demandez à Claude, Cursor ou un autre client MCP ce qui a échoué, et lancez des synchronisations ou de nouvelles tentatives.',
      },
      signIn: {
        title: 'Options de connexion',
        body: 'E-mail et mot de passe avec double authentification, authentification unique via OIDC, ou en-têtes de votre proxy inverse.',
      },
      settingsExport: {
        title: 'Export et import de la configuration',
        body: 'Téléchargez la configuration dans un fichier JSON et chargez-la dans une nouvelle instance.',
      },
    },
  },

  install: {
    title: 'Installer',
    lede: 'Gitea Mirror tourne à côté de votre serveur Gitea ou Forgejo. Après l’installation, tout se passe dans le navigateur.',
    before: 'Avant de commencer',
    needs: [
      'Un serveur Gitea ou Forgejo que vous pouvez joindre, et un jeton d’accès pour celui-ci.',
      'Un jeton pour votre source. Sur GitHub, c’est un jeton classique avec `repo` et `read:org`.',
      'Gitea récupère le code lui-même : le serveur Gitea doit donc aussi pouvoir joindre votre source.',
    ],
    quickstart: 'Démarrage rapide',
    tokens: 'Jetons et permissions',
  },

  installation: {
    label: 'Méthode d’installation',
    fromSource: 'Code source',
    copy: 'Copier la commande',
    copied: 'Copié',
    copyFailed: 'Impossible de la copier pour vous. La commande est sélectionnée, appuyez sur Ctrl+C ou ⌘C.',
    open: 'Ouvrez http://localhost:4321',
    compose: {
      download: 'Téléchargez le fichier compose',
      start: 'Démarrez-le',
      openText:
        'Créez le premier compte, qui devient l’administrateur, puis ajoutez votre source et votre destination sur la page Configuration.',
      note: 'Les données sont dans `./data` à côté du fichier. Le conteneur tourne en 1000:1000 ; définissez `PUID` et `PGID` si votre utilisateur est différent.',
    },
    docker: {
      start: 'Démarrez le conteneur',
      openText:
        'Créez le premier compte, qui devient l’administrateur. Derrière un proxy inverse, mettez dans BETTER_AUTH_URL l’adresse que vous utilisez.',
      note: 'L’image est construite pour amd64 et arm64 et tourne avec un utilisateur non root. Voir [Docker](/docs/deployment/#docker) pour un compose avec toutes les options.',
    },
    helm: {
      install: 'Installez le chart',
      reach: 'Accédez-y',
      note: 'La version du chart suit celle de l’application. Voir [Helm](/docs/deployment/#kubernetes-with-helm) pour les values, l’ingress et les secrets.',
    },
    nix: {
      run: 'Lancez-le depuis le flake',
      openText: 'Les secrets sont générés et la base de données est créée au premier démarrage.',
      note: 'Les données vont dans `~/.local/share/gitea-mirror` sauf si vous définissez `DATA_DIR`. Un module NixOS est inclus ; voir [Nix et NixOS](/docs/deployment/#nix-and-nixos).',
    },
    proxmox: {
      run: 'Exécutez ceci dans le shell de Proxmox VE',
      note: 'Le script crée et configure un conteneur LXC. Il est maintenu par le projet [Proxmox VE Community Scripts](https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror).',
    },
    source: {
      build: 'Clonez et compilez',
      secrets: 'Définissez les deux secrets une fois, puis démarrez',
      note: 'Nécessite [Bun](https://bun.sh). Voir [Bare metal avec Bun](/docs/deployment/#bare-metal-with-bun) pour le faire tourner sous systemd.',
    },
  },

  problems: {
    title: 'Pourquoi on l’utilise',
    all: 'Tous les guides',
    items: {
      access: {
        title: 'Au cas où vous perdriez l’accès à GitHub',
        body: 'Des comptes sont bloqués, des jetons fuient, des organisations sont supprimées. Une copie sur votre propre serveur garde le code, les tickets et les publications que vous perdriez sinon avec eux.',
        link: 'Guide de sauvegarde GitHub',
      },
      depend: {
        title: 'Pour garder les projets dont vous dépendez',
        body: 'Les dépôts sur lesquels vous construisez sont archivés, retirés ou réécrits. Mettez en miroir les organisations et les projets étoilés sur lesquels vous comptez, et continuez à travailler s’ils disparaissent.',
        link: 'Guide des dépôts étoilés',
      },
      move: {
        title: 'Pour passer à votre propre Gitea',
        body: 'Mettez d’abord tout en miroir, gardez-le synchronisé pendant que vous vérifiez, et basculez quand vous êtes prêt. Rien ne change sur la source.',
        link: 'Guide de migration',
      },
    },
  },

  faq: {
    title: 'Questions',
    lede: 'Les réponses courtes. [La FAQ](/docs/faq/) contient le reste.',
    items: [
      {
        q: 'Est-ce gratuit ?',
        a: 'Oui. Gitea Mirror est open source sous licence AGPL-3.0 et n’a pas d’offre payante. Vous le faites tourner, ainsi que le serveur Gitea ou Forgejo dans lequel il met en miroir, sur votre propre matériel.',
      },
      {
        q: 'Faut-il déjà un serveur Gitea ou Forgejo ?',
        a: 'Oui. Gitea Mirror crée et gère des miroirs sur un serveur que vous exploitez déjà ; il n’en inclut pas. Les deux peuvent tourner sur la même machine.',
      },
      {
        q: 'Où le code se retrouve-t-il ?',
        a: 'Dans Gitea ou Forgejo, sous forme de dépôts miroirs que vous pouvez parcourir et cloner comme les autres. Gitea Mirror garde lui-même sa configuration, l’historique des tâches et les éventuels instantanés de force-push, ainsi que des clones bare pour les cibles push GitHub ou GitLab.',
      },
      {
        q: 'À quelle fréquence synchronise-t-il ?',
        a: 'Selon la planification que vous définissez, de toutes les heures à une fois par jour, ou avec n’importe quel intervalle ou expression cron via SCHEDULE_INTERVAL. Gitea et Forgejo actualisent aussi chaque miroir selon leur propre intervalle, 8 heures par défaut.',
      },
      {
        q: 'Fonctionne-t-il avec GitHub Enterprise ou un GitLab auto-hébergé ?',
        a: 'Oui. Saisissez l’adresse du serveur comme URL d’instance de la source. GitHub Enterprise Cloud avec résidence des données nécessite la variable d’environnement GH_API_URL.',
      },
      {
        q: 'Est-il prêt pour un usage professionnel ?',
        a: 'C’est un projet communautaire, sans contrat de support ni SLA. Il convient aux homelabs, aux développeurs indépendants et aux petites équipes à l’aise avec l’hébergement de leurs propres services.',
      },
    ],
  },

  closing: {
    title: 'Installez-le à côté de votre Gitea',
    body: 'Démarrez le conteneur, ajoutez un jeton pour votre source et un pour votre destination, puis choisissez quoi mettre en miroir. Open source depuis mai 2025, plus de 190 publications, AGPL-3.0.',
    quickstart: 'Lire le démarrage rapide',
    github: 'Voir sur GitHub',
  },
};

export default fr;
