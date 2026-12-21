import type { SiteText } from './en';

const de: SiteText = {
  meta: {
    title: 'Gitea Mirror: Selbst gehostetes GitHub-Backup in Gitea oder Forgejo',
    description:
      'Spiegle Repositories von GitHub, GitLab, Gitea, Forgejo, Gitee und einfache Git-Repositories in dein eigenes Gitea oder Forgejo, mit Issues, Pull Requests, Releases, Wikis und LFS. Kostenlos, Open Source, bereit für Docker und Helm.',
    keywords:
      'github backup, github sichern, selbst gehostetes github backup, github zu gitea, gitlab zu gitea, gitea mirror, forgejo mirror, codeberg backup, git mirror, repository backup, github notfallwiederherstellung, github backup docker, helm chart, git selbst hosten',
    ogImageAlt:
      'Gitea Mirror. Deine Repos. Auf deinem Server. Sichere GitHub und GitLab in deinem eigenen Gitea oder Forgejo, neben einem Screenshot des Dashboards',
    featureList: [
      'Zeitgesteuertes Spiegeln in Gitea oder Forgejo',
      'Quellen: GitHub, GitLab, Gitea, Forgejo, Gitee (Beta) und Git-URL',
      'Issues, Pull Requests, Releases, Wikis und LFS',
      'Force-Push-Erkennung mit Freigabe oder wiederherstellbaren Snapshots',
      'Benachrichtigungen an ntfy, Apprise, Gotify oder einen Webhook',
      'Push-Mirrors zu GitHub und GitLab (Beta)',
      'REST-API, API-Schlüssel und ein MCP-Server',
      'Installation mit Docker, Helm, Nix und Proxmox',
    ],
  },

  header: {
    home: 'Startseite von Gitea Mirror',
    mainNav: 'Hauptnavigation',
    nav: {
      coverage: 'Was es spiegelt',
      install: 'Installation',
      docs: 'Doku',
      guides: 'Anleitungen',
      compare: 'Vergleich',
    },
    openMenu: 'Menü öffnen',
    closeMenu: 'Menü schließen',
    installWithDocker: 'Mit Docker installieren',
    language: 'Sprache',
    lightMode: 'Zum hellen Design wechseln',
    darkMode: 'Zum dunklen Design wechseln',
    github: 'Gitea Mirror auf GitHub',
    githubStars: 'Gitea Mirror auf GitHub, {stars} Sterne',
  },

  footer: {
    about: 'Spiegelt Repositories von GitHub, GitLab, Gitea, Forgejo und Gitee auf einen Gitea- oder Forgejo-Server unter deiner Kontrolle.',
    product: 'Produkt',
    reference: 'Referenz',
    project: 'Projekt',
    links: {
      documentation: 'Dokumentation',
      quickstart: 'Schnellstart',
      guides: 'Anleitungen',
      compare: 'Vergleich',
      faq: 'FAQ',
      sources: 'Quellen',
      destinations: 'Ziele',
      environment: 'Umgebungsvariablen',
      api: 'API',
      mcp: 'MCP-Server',
      github: 'GitHub',
      releases: 'Releases',
      discussions: 'Diskussionen',
      issue: 'Problem melden',
    },
    license: '© {year} Gitea Mirror. Freie Software unter der [AGPL-3.0](https://github.com/RayLabsHQ/gitea-mirror/blob/main/LICENSE).',
    madeBy: 'Entwickelt von [RayLabs](https://raylabs.io)',
  },

  hero: {
    title: ['Deine Repos.', 'Auf deinem Server.'],
    tagline: 'Sichere GitHub und GitLab in deinem eigenen Gitea oder Forgejo.',
    lede: 'Gitea Mirror kopiert deine Repositories auf einen Server, den du betreibst, und hält sie nach Zeitplan synchron. Außerdem bringt es Wikis und LFS mit, Issues und Pull Requests von GitHub, GitLab, Gitea und Forgejo, und Releases von GitHub, Gitea und Forgejo.',
    install: 'Mit Docker installieren',
    github: 'Auf GitHub ansehen',
    license: 'Kostenlos und Open Source unter AGPL-3.0.',
  },

  release: {
    latest: 'Neuestes Release {tag}',
    latestAgo: 'Neuestes Release {tag}, {when}',
    end: '.',
  },

  screens: {
    label: 'Seiten der App',
    tabs: {
      dashboard: {
        label: 'Dashboard',
        short: 'Dashboard',
        alt: 'Das Dashboard: wie viele Repositories gespiegelt sind, wann die letzte Synchronisierung lief, die Repositories mit ihrem Status und die letzten Aktivitäten',
      },
      repositories: {
        label: 'Repositories',
        short: 'Repos',
        alt: 'Die Seite Repositories: jedes Repository mit Ziel, Status und Zeit der letzten Spiegelung, mit der Schaltfläche Synchronisieren in jeder Zeile',
      },
      organizations: {
        label: 'Organisationen',
        short: 'Orgs',
        alt: 'Die Seite Organisationen: jede Organisation mit Rolle, Quelle, Ziel, Anzahl der Repositories und Mirror-Status',
      },
      storage: {
        label: 'Speicher',
        short: 'Platz',
        alt: 'Die Seite Speicher: wie viel Platz die Mirrors belegen und woraus er besteht, und jedes Repository mit seinen Größen und einem Balken',
      },
      configuration: {
        label: 'Konfiguration',
        short: 'Konfig',
        alt: 'Die Seite Konfiguration auf dem Tab Verbindungen: die Quellen, aus denen Repositories importiert werden, und die Verbindung zu Gitea',
      },
      activity: {
        label: 'Aktivitätsprotokoll',
        short: 'Aktivität',
        alt: 'Das Aktivitätsprotokoll: eine Zeile pro Durchlauf und ein geöffneter Durchlauf mit dem fehlgeschlagenen Repository, dem Fehler und einer Schaltfläche zum Wiederholen',
      },
    },
  },

  coverage: {
    title: 'Was gespiegelt wird',
    lede: 'Der Code kommt immer mit. Alles andere hängt davon ab, was die API der Quelle hergibt, deshalb hier pro Quelle.',
    pullRequests:
      '**Pull Requests kommen als Issues an.** Die API von Gitea kann bestehende Pull Requests nicht importieren, deshalb wird jeder zu einem Issue, das Autor, Branches, Commits und geänderte Dateien auflistet.',
    destinations:
      '**Ziele.** Gitea und Forgejo bekommen Pull-Mirrors mit allem aus der Tabelle. GitHub und GitLab, in Beta, erhalten nur Branches und Tags, die bei jeder Synchronisierung überschrieben werden.',
    sourcesLink: 'Details zu jeder Quelle',
    destinationsLink: 'Ziele',
    caption: 'Was jede Quelle spiegeln kann',
    mirroredFrom: 'Gespiegelt von',
    rows: {
      code: { label: 'Code, Branches und Tags', detail: '' },
      wiki: { label: 'Wiki', detail: '' },
      lfs: { label: 'LFS-Objekte', detail: '' },
      releases: { label: 'Releases und ihre Dateien', detail: '' },
      issues: { label: 'Issues, Labels und Meilensteine', detail: '' },
      pullRequests: { label: 'Pull Requests', detail: 'als Issues kopiert' },
      organizations: { label: 'Organisationen und Repos mit Stern', detail: '' },
      discovery: { label: 'Neue Repositories bei jeder Synchronisierung erkennen', detail: '' },
      forcePush: { label: 'Force-Push-Erkennung', detail: '' },
    },
    yes: 'Ja',
    no: 'Nein',
    beta: 'BETA',
    note: 'Die Spalte „Gitea, Forgejo“ gilt auch für Codeberg. Git URL steht für jeden Host, von dem du über http(s) klonen kannst, in Beta.',
  },

  protection: {
    title: 'Umgeschriebene Historie abfangen, bevor sie synchronisiert wird',
    lede: 'Ein Force-Push auf GitHub kann Commits verwerfen. Ein einfacher Mirror zieht mit, und die alte Historie ist weg. Vor jeder Synchronisierung, die es ausführt, vergleicht Gitea Mirror die Branch-Spitzen mit GitHub. Wenn ein Branch zurückgesprungen, abgewichen oder verschwunden ist, macht es das, was du gewählt hast.',
    modes: {
      smart: { name: 'Smart', note: 'Standard', body: 'Sichert den aktuellen Mirror als Git-Bundle und synchronisiert dann.' },
      block: { name: 'Blockieren & freigeben', note: '', body: 'Hält die Synchronisierung an, bis du sie freigibst oder verwirfst.' },
      always: {
        name: 'Immer sichern',
        note: '',
        body: 'Erstellt vor jeder Synchronisierung einen Snapshot, ob umgeschrieben wurde oder nicht. Braucht den meisten Speicherplatz.',
      },
    },
    scope:
      'Das gilt für GitHub-Quellen und für die Synchronisierungen, die Gitea Mirror ausführt. Gitea und Forgejo ziehen jeden Mirror außerdem nach ihrem eigenen Zeitplan, und eine Umschreibung, die sie zuerst ziehen, wird nicht erkannt. Eine Einstellung [schaltet diesen Zeitplan ab](/docs/force-push-protection/#turning-off-giteas-own-schedule).',
    unchecked:
      'Kann die Prüfung wegen eines Ratenlimits oder eines Netzwerkfehlers nicht abgeschlossen werden, läuft die Synchronisierung trotzdem. [So funktioniert die Erkennung](/docs/force-push-protection/)',
    alt: 'Die Karte Schutz vor destruktiven Updates in der App, mit vier Optionen für Force-Pushes auf GitHub: Deaktiviert, Immer sichern, Smart und Blockieren & freigeben. Smart ist ausgewählt.',
    caption: 'Die Einstellung in der App, unter Konfiguration, Automatisierung.',
    restore: {
      title: 'Die alte Historie zurückholen',
      body: 'Stelle einen Snapshot in der App wieder her, und seine Branches und Tags kommen in ein neues privates Repository neben dem Mirror. Der Mirror bleibt, wie er ist, und Actions sind im neuen Repository abgeschaltet, sodass aus dem alten Code nichts von selbst läuft.',
      link: '[Einen Snapshot wiederherstellen](/docs/force-push-protection/#restoring-a-snapshot)',
      alt: 'Der Snapshots-Dialog in der App für ein Repository mit vier Snapshots. Jeder zeigt Datum, Größe, Branches und Tags, den Grund und eine Schaltfläche zum Wiederherstellen.',
      caption: 'Die Snapshots eines Repositorys, geöffnet über sein Menü.',
    },
  },

  automation: {
    title: 'Hält sich selbst synchron',
    lede: 'Einmal einrichten. Danach hörst du nur noch davon, wenn es dich braucht.',
    items: {
      schedule: {
        title: 'Nach Zeitplan',
        body: 'Stündlich bis einmal täglich, ab einer Startzeit, die du wählst. Gitea aktualisiert außerdem jeden Mirror in seinem eigenen Intervall.',
      },
      discovery: {
        title: 'Neue Repositories inklusive',
        body: 'Der automatische Import findet bei jeder Synchronisierung neue Repositories in deinen Quellen, und das automatische Spiegeln legt ihre Mirrors an.',
      },
      restart: {
        title: 'Macht nach einem Neustart weiter',
        body: 'Jobs, die ein Neustart oder Absturz abgebrochen hat, laufen weiter, wenn die App wieder startet, und ein Lauf, der während der Ausfallzeit verpasst wurde, wird dann nachgeholt.',
      },
      alerts: {
        title: 'Meldet sich, wenn etwas fehlschlägt',
        body: 'Fehlgeschlagene Synchronisierungen und Mirrors, die Gitea nicht mehr aktualisiert, können ntfy, Apprise, Gotify oder deinen eigenen Webhook benachrichtigen.',
      },
    },
    alt: 'Die Karte Automatische Synchronisierung in der App: ein täglicher Zeitplan um 22 Uhr, mit eingeschaltetem automatischem Import und Spiegeln neuer Repositories',
    caption: 'Automatische Synchronisierung, unter Konfiguration, Automatisierung.',
  },

  cron: {
    title: 'Warum nicht ein Cron-Job mit `git clone --mirror`?',
    lede: 'Für eine Handvoll Repositories, bei denen nur der Code zählt, reicht ein Skript. Das hier bleibt dann an dir hängen.',
    topic: 'Thema',
    scriptColumn: 'Cron und `git clone --mirror`',
    appColumn: 'Gitea Mirror',
    scriptLabel: 'Skript:',
    appLabel: 'Gitea Mirror:',
    rows: {
      discovery: {
        topic: 'Repositories finden',
        script: 'Du pflegst die Liste und fügst neue Repositories von Hand hinzu.',
        app: 'Ist der automatische Import an, werden neue Repositories in deinen Konten, Organisationen und Sternen bei jeder Synchronisierung übernommen.',
      },
      metadata: {
        topic: 'Issues, Pull Requests, Releases',
        script: 'Bleiben auf der Quelle.',
        app: 'Von GitHub kopiert. Releases kommen auch von Gitea und Forgejo.',
      },
      wikis: {
        topic: 'Wikis und LFS',
        script: 'Eigene Klone und zusätzliche Befehle.',
        app: 'Werden mit dem Repository gespiegelt.',
      },
      history: {
        topic: 'Umgeschriebene Historie',
        script: 'Der nächste Lauf überschreibt deine Kopie.',
        app: 'Wird bei GitHub-Quellen vor jeder eigenen Synchronisierung geprüft: erst ein Snapshot, oder die Synchronisierung wartet auf deine Freigabe.',
      },
      failures: {
        topic: 'Fehler',
        script: 'Bleiben still, außer du richtest Alarme ein.',
        app: 'Pro Repository protokolliert, mit Alarmen an ntfy, Apprise, Gotify oder einen Webhook.',
      },
      browsing: {
        topic: 'Ansehen',
        script: 'Ein Bare-Repository auf der Platte.',
        app: 'Die Weboberfläche von Gitea, Suche und Clone-URLs.',
      },
      credentials: {
        topic: 'Zugangsdaten',
        script: 'Du entscheidest, wo die Tokens liegen.',
        app: 'Verschlüsselt gespeichert mit AES-256-GCM.',
      },
    },
  },

  also: {
    title: 'Außerdem in der App',
    groups: {
      organize: 'Organisieren',
      connect: 'Verbinden',
      run: 'Betreiben',
    },
    items: {
      strategies: {
        title: 'Mirror-Strategien',
        body: 'Behalte die Besitzer der Quelle, leg alles in eine Organisation, alles unter dein eigenes Konto, oder kombiniere beides.',
      },
      storage: {
        title: 'Speicher-Seite',
        body: 'Wie viel Platz jedes Repository und seine Releases belegen, gemessen bei der Synchronisierung.',
      },
      cleanup: {
        title: 'Bereinigung',
        body: 'Leg fest, was mit Mirrors passiert, deren Quelle gelöscht wurde: behalten, archivieren oder entfernen.',
      },
      releaseFiles: {
        title: 'Release-Dateien im Griff',
        body: 'Behalte die Notizen aller Releases, lade Dateien aber nur für die letzten paar hoch, global oder pro Repository.',
      },
      push: {
        title: 'Push zu GitHub oder GitLab',
        body: 'Behalte eine zweite Kopie auf einem anderen Host. Nur Branches und Tags, in Beta.',
      },
      api: {
        title: 'REST-API und API-Schlüssel',
        body: 'Automatisiere Importe, Spiegelungen und Synchronisierungen per Skript, mit Schlüsseln für vollen Zugriff oder nur zum Lesen.',
      },
      mcp: {
        title: 'MCP-Server',
        body: 'Frag Claude, Cursor oder einen anderen MCP-Client, was fehlgeschlagen ist, und starte Synchronisierungen oder Wiederholungen.',
      },
      signIn: {
        title: 'Anmeldeoptionen',
        body: 'E-Mail und Passwort mit Zwei-Faktor, Single Sign-on über OIDC oder Header von deinem Reverse Proxy.',
      },
      settingsExport: {
        title: 'Einstellungen exportieren und importieren',
        body: 'Lade die Einstellungen als JSON-Datei herunter und spiel sie in eine neue Instanz ein.',
      },
    },
  },

  install: {
    title: 'Installation',
    lede: 'Gitea Mirror läuft neben deinem Gitea- oder Forgejo-Server. Alles nach der Installation passiert im Browser.',
    before: 'Bevor du anfängst',
    needs: [
      'Ein Gitea- oder Forgejo-Server, den du erreichst, und ein Zugriffstoken dafür.',
      'Ein Token für deine Quelle. Auf GitHub ist das ein klassisches Token mit `repo` und `read:org`.',
      'Gitea zieht den Code selbst, also muss auch der Gitea-Server deine Quelle erreichen.',
    ],
    quickstart: 'Schnellstart',
    tokens: 'Tokens und Berechtigungen',
  },

  installation: {
    label: 'Installationsart',
    fromSource: 'Aus Quellcode',
    copy: 'Befehl kopieren',
    copied: 'Kopiert',
    copyFailed: 'Kopieren hat nicht geklappt. Der Befehl ist markiert, drück Strg+C oder ⌘C.',
    open: 'http://localhost:4321 öffnen',
    compose: {
      download: 'Compose-Datei herunterladen',
      start: 'Starten',
      openText:
        'Lege das erste Konto an, es wird zum Admin, und füge dann auf der Seite Konfiguration deine Quelle und dein Ziel hinzu.',
      note: 'Die Daten liegen in `./data` neben der Datei. Der Container läuft als 1000:1000; setze `PUID` und `PGID`, wenn dein Benutzer abweicht.',
    },
    docker: {
      start: 'Container starten',
      openText:
        'Lege das erste Konto an, es wird zum Admin. Hinter einem Reverse Proxy setzt du BETTER_AUTH_URL auf die Adresse, die du verwendest.',
      note: 'Das Image wird für amd64 und arm64 gebaut und läuft als Benutzer ohne Root-Rechte. Unter [Docker](/docs/deployment/#docker) findest du Compose mit allen Optionen.',
    },
    helm: {
      install: 'Chart installieren',
      reach: 'Erreichbar machen',
      note: 'Die Chart-Version entspricht der App-Version. Unter [Helm](/docs/deployment/#kubernetes-with-helm) findest du Values, Ingress und Secrets.',
    },
    nix: {
      run: 'Aus dem Flake starten',
      openText: 'Beim ersten Start werden die Secrets erzeugt und die Datenbank angelegt.',
      note: 'Die Daten landen in `~/.local/share/gitea-mirror`, außer du setzt `DATA_DIR`. Ein NixOS-Modul ist dabei; siehe [Nix und NixOS](/docs/deployment/#nix-and-nixos).',
    },
    proxmox: {
      run: 'Das hier in der Proxmox-VE-Shell ausführen',
      note: 'Das Skript erstellt einen LXC-Container und richtet ihn ein. Es wird vom Projekt [Proxmox VE Community Scripts](https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror) gepflegt.',
    },
    source: {
      build: 'Klonen und bauen',
      secrets: 'Die zwei Secrets einmal setzen, dann starten',
      note: 'Braucht [Bun](https://bun.sh). Unter [Bare Metal mit Bun](/docs/deployment/#bare-metal-with-bun) steht, wie es unter systemd läuft.',
    },
  },

  problems: {
    title: 'Warum Leute es nutzen',
    all: 'Alle Anleitungen',
    items: {
      access: {
        title: 'Falls du den Zugang zu GitHub verlierst',
        body: 'Konten werden gesperrt, Tokens werden geleakt, Organisationen werden gelöscht. Eine Kopie auf deinem eigenen Server behält den Code, die Issues und die Releases, die du sonst mit ihnen verlieren würdest.',
        link: 'Anleitung zum GitHub-Backup',
      },
      depend: {
        title: 'Um die Projekte zu behalten, auf die du angewiesen bist',
        body: 'Repositories, auf denen du aufbaust, werden archiviert, entfernt oder umgeschrieben. Spiegle die Organisationen und Projekte mit Stern, auf die du dich verlässt, und arbeite weiter, wenn sie verschwinden.',
        link: 'Anleitung zu Repositories mit Stern',
      },
      move: {
        title: 'Um auf dein eigenes Gitea umzuziehen',
        body: 'Spiegle zuerst alles, halte es synchron, während du es prüfst, und wechsle, wenn du so weit bist. An der Quelle ändert sich nichts.',
        link: 'Anleitung zur Migration',
      },
    },
  },

  faq: {
    title: 'Fragen',
    lede: 'Die kurzen Antworten. Den Rest findest du in [der FAQ](/docs/faq/).',
    items: [
      {
        q: 'Ist es kostenlos?',
        a: 'Ja. Gitea Mirror ist Open Source unter der AGPL-3.0 und hat keine kostenpflichtige Stufe. Du betreibst es, und den Gitea- oder Forgejo-Server, in den es spiegelt, auf deiner eigenen Hardware.',
      },
      {
        q: 'Brauche ich schon einen Gitea- oder Forgejo-Server?',
        a: 'Ja. Gitea Mirror erstellt und verwaltet Mirrors auf einem Server, den du schon betreibst; es bringt keinen mit. Beide können auf derselben Maschine laufen.',
      },
      {
        q: 'Wo landet der Code?',
        a: 'In Gitea oder Forgejo, als Mirror-Repositories, die du wie jedes andere ansehen und klonen kannst. Gitea Mirror selbst speichert seine Einstellungen, den Job-Verlauf und eventuelle Force-Push-Snapshots, dazu Bare-Klone für Push-Ziele auf GitHub oder GitLab.',
      },
      {
        q: 'Wie oft synchronisiert es?',
        a: 'Nach dem Zeitplan, den du festlegst, von stündlich bis einmal täglich, oder mit jedem Intervall oder Cron-Ausdruck über SCHEDULE_INTERVAL. Gitea und Forgejo aktualisieren jeden Mirror außerdem in ihrem eigenen Intervall, standardmäßig alle 8 Stunden.',
      },
      {
        q: 'Funktioniert es mit GitHub Enterprise oder einem selbst gehosteten GitLab?',
        a: 'Ja. Gib die Serveradresse als Instanz-URL der Quelle ein. GitHub Enterprise Cloud mit Datenresidenz braucht die Umgebungsvariable GH_API_URL.',
      },
      {
        q: 'Ist es bereit für den Einsatz im Unternehmen?',
        a: 'Es ist ein Community-Projekt ohne Supportvertrag oder SLA. Es passt zu Homelabs, unabhängigen Entwicklern und kleinen Teams, die damit vertraut sind, eigene Dienste zu betreiben.',
      },
    ],
  },

  closing: {
    title: 'Betreib es neben deinem Gitea',
    body: 'Starte den Container, füge ein Token für deine Quelle und eines für dein Ziel hinzu und wähle aus, was gespiegelt wird. Open Source seit Mai 2025, 190+ Releases, AGPL-3.0.',
    quickstart: 'Schnellstart lesen',
    github: 'Auf GitHub ansehen',
  },
};

export default de;
