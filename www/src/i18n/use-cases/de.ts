import type { UseCaseTranslations } from "./types";

const translations: UseCaseTranslations = {
  title: "Anwendungsfälle für Gitea Mirror",
  description:
    "Schritt-für-Schritt-Anleitungen zum Sichern und Migrieren von Repositories mit Gitea Mirror: GitHub, GitLab und Codeberg als Quelle, Helm, Proxmox, Unraid und die API.",
  groups: {
    "Backing up": "Sichern",
    "Other sources and destinations": "Andere Quellen und Ziele",
    "Moving to your own server": "Umzug auf den eigenen Server",
    "Installing and running": "Installation und Betrieb",
  },
  cases: {
    "backup-github-repositories": {
      title: "GitHub-Repositories sichern",
      summary:
        "Spiegle GitHub-Repositories laufend in ein selbst gehostetes Gitea, damit deine Nebenprojekte sicher sind, auch wenn GitHub mal hakt.",
      painPoint:
        "Homelabber verlassen sich darauf, dass GitHub erreichbar ist, wollen aber lokale Backups, die Historie, Metadaten und LFS-Dateien bewahren.",
      outcome:
        "Automatische Synchronisierungen erfassen die vollständige Historie, Metadaten und Dateispeicher, sodass du immer eine aktuelle lokale Kopie hast.",
      tags: ["Redundanz", "Laufende Synchronisierung", "Homelab"],
    },
    "deploy-with-helm-chart": {
      title: "Mit dem Helm-Chart installieren",
      summary:
        "Installiere das Projekt mit dem gepflegten Helm-Chart in wenigen Befehlen auf Kubernetes, damit dein Backup-Mirror rund läuft.",
      painPoint:
        "Self-Hoster wollen reproduzierbare Git-Backups, ohne für jeden Cluster und jedes Upgrade eigene Manifeste zu schreiben.",
      outcome:
        "Versionierte Helm-Values halten die Backup-Konfiguration fest, sodass Neuinstallationen und Upgrades schnell, skriptbar und risikoarm sind.",
      tags: ["Kubernetes", "Helm", "Homelab"],
    },
    "proxmox-lxc-homelab": {
      title: "Auf Proxmox LXC starten",
      summary:
        "Starte gitea-mirror mit dem Einzeiler-Skript für Proxmox VE in einem passend eingestellten LXC-Container für die Backups in deinem Lab.",
      painPoint:
        "Proxmox-Homelabber wollen ein wiederholbares Git-Backup, ohne Container, Volumes und Dienste von Hand zu verdrahten.",
      outcome:
        "Das Community-Skript legt den Container an, installiert Bun und richtet die Persistenz ein, sodass das Spiegeln wenige Minuten nach dem Start funktioniert.",
      tags: ["Proxmox", "Automatisierung", "Homelab"],
    },
    "sync-github-to-self-hosted-gitea": {
      title: "GitHub mit selbst gehostetem Gitea synchronisieren",
      summary:
        "Lass Mirrors laufend synchronisieren, damit dein Gitea im Homelab ohne manuelle Pulls im Gleichschritt mit GitHub bleibt.",
      painPoint:
        "Bastler wollen ein lokales Gitea synchron halten, aber Cron-Jobs mit `git pull --mirror` scheitern an Metadaten und neuen Repositories.",
      outcome:
        "Gitea Mirror erkennt Repositories automatisch, synchronisiert Metadaten und hält Intervalle ein, sodass deine Kopie im LAN stündlich dem Original entspricht.",
      tags: ["Laufende Synchronisierung", "Selbst gehostet", "Homelab"],
    },
    "preserve-github-history": {
      title: "GitHub-Historie dauerhaft bewahren",
      summary:
        "Archiviere Commit-Historie, Issues und Releases in Gitea, damit Nebenprojekte gelöschte Konten oder Repositories überstehen.",
      painPoint:
        "Archivare im Homelab fürchten, dass Änderungen bei SaaS-Anbietern jahrelange Arbeit auslöschen, aber manuelle Exporte verpassen Metadaten und LFS-Dateien.",
      outcome:
        "Mirrors nach Zeitplan erfassen die vollständige Historie samt Metadaten und geben dir ein abgekoppeltes Archiv unter deiner Kontrolle.",
      tags: ["Archivierung", "Metadaten", "Homelab"],
    },
    "github-backup-automation": {
      title: "GitHub-Backups automatisieren",
      summary:
        "Ersetze anfällige Skripte durch Zeitpläne nach festen Regeln, Health-Checks und Warnungen, damit deine Git-Backups verlässlich bleiben.",
      painPoint:
        "Cron-Jobs und Shell-Skripte scheitern stillschweigend, und gerade wenn du eine Wiederherstellung brauchst, sind die Mirrors veraltet.",
      outcome:
        "Gitea Mirror verfolgt den Status der Synchronisierung, wiederholt Fehlschläge und stellt Health-Endpunkte bereit, sodass du jedem Backup-Lauf vertrauen kannst.",
      tags: ["Automatisierung", "Monitoring", "Homelab"],
    },
    "starred-repos-collection": {
      title: "Eine Sammlung deiner Repositories mit Stern aufbauen",
      summary:
        "Spiegle GitHub-Projekte mit Stern in deine eigene Gitea-Bibliothek, damit deine Favoriten durchsuchbar bleiben, auch wenn das Original verschwindet.",
      painPoint:
        "Sammler vergeben Dutzende Sterne, verlieren die Repositories aber, wenn die Besitzer sie löschen oder umbenennen, und eine Offline-Kopie gibt es nicht.",
      outcome:
        "Jeder Stern landet in einer eigenen Gitea-Organisation, mit allen Metadaten, zum langfristigen Herumprobieren.",
      tags: ["Sammeln", "Automatisierung", "Homelab"],
    },
    "vendor-lock-in-prevention": {
      title: "Bereit sein, GitHub zu verlassen",
      summary:
        "Halte einen stets aktuellen Mirror, damit du von GitHub auf selbst gehostete Werkzeuge umsteigen kannst, sobald sich die Regeln ändern.",
      painPoint:
        "Unabhängige Entwickler sorgen sich um Preise, Änderungen bei der Anmeldung oder neue Nutzungsbedingungen, haben aber keine laufende Alternative, auf die sie sofort umschalten können.",
      outcome:
        "Dank laufender Mirrors kannst du den DNS-Eintrag auf Gitea umstellen, lokal weiterarbeiten und Alternativen ohne Ausfallzeit prüfen.",
      tags: ["Anbieterunabhängigkeit", "Kontinuität", "Homelab"],
    },
    "migrate-github-to-gitea": {
      title: "Von GitHub zu Gitea migrieren",
      summary:
        "Zieh Repositories, Issues, PRs, Releases und Wikis auf ein selbst gehostetes Gitea um und lass beide Plattformen parallel laufen, bis der Wechsel sitzt.",
      painPoint:
        "Einmalige Migrationen kopieren den Code und verlieren alles andere, deshalb kehren Teams nach wenigen Wochen zu GitHub zurück.",
      outcome:
        "Ein laufend aktualisierter Mirror nimmt das ganze Projekt mit, und du stellst den Standard erst um, wenn Lesezugriffe und CI schon auf Gitea laufen.",
      tags: ["Migration", "Selbst gehostet", "Metadaten"],
    },
    "mirror-git-lfs-repositories": {
      title: "Git-LFS-Repositories spiegeln",
      summary:
        "Nimm LFS-Objekte mit in deine Mirrors und schalte LFS pro Repository aus, wenn ein kaputter LFS-Speicher die ganze Migration blockiert.",
      painPoint:
        "Ein Repository mit fehlenden LFS-Objekten lässt seine gesamte Gitea-Migration scheitern, und ein globaler LFS-Schalter erzwingt eine Alles-oder-nichts-Entscheidung.",
      outcome:
        "Einstellungen pro Repository spiegeln LFS-Inhalte, wo es funktioniert, und überspringen sie, wo nicht, sodass kein Repository zurückbleibt.",
      tags: ["Git LFS", "Ausnahmen", "Fehlerbehebung"],
    },
    "github-api-rate-limits": {
      title: "GitHub-API-Ratenlimits überstehen",
      summary:
        "Versteh, was das Kontingent von 5.000 Anfragen pro Stunde fürs Spiegeln bedeutet und warum bedingte Anfragen häufige Synchronisierungen fast kostenlos machen.",
      painPoint:
        "Synchronisierungen mit vielen Metadaten über Hunderte Repositories können das stündliche API-Kontingent aufbrauchen und naive Mirror-Werkzeuge ausbremsen.",
      outcome:
        "Bedingte Anfragen mit ETags machen aus unveränderten Antworten kostenlose 304er, sodass die Kosten einer Synchronisierung davon abhängen, was sich geändert hat, und nicht davon, wie oft du nachsiehst.",
      tags: ["GitHub-API", "Performance", "Zeitplanung"],
    },
    "mirror-github-issues-pull-requests": {
      title: "Issues und Pull Requests spiegeln",
      summary:
        "Nimm Issue-Threads, Review-Diskussionen, Releases und Wikis mit nach Gitea, ehrlich umgewandelt, wo sich die Plattformen unterscheiden.",
      painPoint:
        "Klone bewahren die Commits, verlieren aber die Historie der Issues und PRs, in der das eigentliche Wissen über das Projekt steckt.",
      outcome:
        "Issues kommen als native Gitea-Issues an, und PRs werden zu durchsuchbaren Einträgen mit Label, samt Commits und Merge-Status.",
      tags: ["Metadaten", "Issues", "Pull Requests"],
    },
    "unraid-github-backup": {
      title: "GitHub-Backup auf Unraid",
      summary:
        "Installiere die Unraid-Vorlage, richte sie auf deinen schon laufenden Gitea-Container und nimm GitHub-Backups in deine appdata-Routine auf.",
      painPoint:
        "Unraid-Nutzer haben die Hardware und ein laufendes Gitea, aber GitHub-Backups von Hand einzurichten heißt Skripte und Cron-Jobs.",
      outcome:
        "Die Vorlage braucht nur einen Port und einen appdata-Ordner, und der Container erzeugt seine Secrets selbst. So laufen geplante Backups mit automatischer Erkennung auf dem NAS, das du ohnehin verwaltest.",
      tags: ["Unraid", "Docker", "Homelab"],
    },
    "mirror-gitlab-to-gitea": {
      title: "GitLab-Projekte nach Gitea spiegeln",
      summary:
        "Richte die Quelle auf gitlab.com oder dein eigenes GitLab und halte Projekte, Gruppen und Untergruppen nach Zeitplan in Gitea gespiegelt.",
      painPoint:
        "Projekte auf GitLab waren für ein Werkzeug, das nur GitHub kannte, unerreichbar, und von Hand angelegte Pull-Mirrors bemerken keine neuen Projekte.",
      outcome:
        "GitLab-Projekte werden über die API erkannt, mit Branches, Tags, Wiki und LFS gespiegelt und wie jedes GitHub-Repository synchron gehalten.",
      tags: ["GitLab", "Quellen"],
    },
    "backup-codeberg-forgejo-repositories": {
      title: "Repositories von Codeberg und Forgejo sichern",
      summary:
        "Nutze eine Gitea- oder Forgejo-Instanz, Codeberg eingeschlossen, als Quelle und Forgejo als eigenes Ziel für die Gegenrichtung.",
      painPoint:
        "Code auf Codeberg oder auf einem zweiten Gitea hatte keinen Platz in einer Backup-Routine nur für GitHub, und Forgejo musste so tun, als wäre es Gitea.",
      outcome:
        "Jeder Gitea- oder Forgejo-Host kann die Quelle sein, Forgejo ist ein eigenständiges Ziel, und jede Zeile merkt sich, wohin sie gespiegelt wurde.",
      tags: ["Codeberg", "Forgejo"],
    },
    "mirror-to-github-or-gitlab": {
      title: "Repositories nach GitHub oder GitLab spiegeln",
      summary:
        "Mach GitHub oder GitLab zum Ziel (Beta): Die Push-Engine hält einen Bare-Klon und pusht Branches und Tags bei jeder Synchronisierung mit Force und Prune.",
      painPoint:
        "GitHub hat keine API für Pull-Mirrors, und GitLab bietet seine nur in einem kostenpflichtigen Tarif. Eine Kopie bei einem gehosteten Dienst bedeutete also Skripte und Cron.",
      outcome:
        "Repositories werden auf dem Ziel angelegt, bei jeder Synchronisierung passend zur Quelle überschrieben und von der Bereinigung über die API des Hosts archiviert oder gelöscht.",
      tags: ["Push-Engine", "GitHub", "GitLab"],
    },
    "automate-mirrors-with-the-api": {
      title: "Mirrors mit der API automatisieren",
      summary:
        "Erstelle einen API-Schlüssel, füge aus einem Skript oder CI-Job ein Repository hinzu, starte einen Mirror und frag den Status ab, ohne das Dashboard zu öffnen.",
      painPoint:
        "Neue Repositories warteten auf den nächsten geplanten Import, und Pipelines konnten den Mirror nicht bitten, aufzuholen.",
      outcome:
        "Ein Schlüssel im Header x-api-key steuert jeden Endpunkt, den auch die Oberfläche nutzt, mit Ablaufdatum und Widerruf auf der Seite Konfiguration.",
      tags: ["API", "CI/CD", "Automatisierung"],
    },
    "adopt-existing-gitea-mirrors": {
      title: "Vorhandene Gitea-Mirrors übernehmen",
      summary:
        "Reconcile vergleicht Gitea mit der Datenbank, übernimmt Mirrors, die von Hand oder von einem älteren Werkzeug angelegt wurden, und setzt Zeilen zurück, deren Mirror verschwunden ist.",
      painPoint:
        "Ein Mirror ohne Zeile in der Datenbank ist für Synchronisierung und Bereinigung unsichtbar, und eine wiederhergestellte Datenbank listet Repositories, die schon da sind.",
      outcome:
        "Ein Probelauf sortiert das Ziel in vier Gruppen, und die zwei optionalen Korrekturen bringen Zeilen und Mirrors wieder in Einklang, ohne etwas zu löschen.",
      tags: ["Reconcile", "Wiederherstellung", "Wartung"],
    },
    "control-release-asset-storage": {
      title: "Speicherplatz für Release-Assets im Griff behalten",
      summary:
        "Behalte die Release Notes jedes gespiegelten Releases, lade Binärdateien aber nur für die neuesten hoch, global oder pro Organisation und Repository.",
      painPoint:
        "Ein Projekt, das alle zwei Wochen Builds für fünf Plattformen veröffentlicht, macht aus einem Release-Mirror Gigabytes an Installern, die nie jemand ausführt.",
      outcome:
        "Zwei unabhängige Limits legen fest, wie viele Releases es auf Gitea gibt und wie viele davon Assets haben, und ein optionaler Schalter löscht auch die Anhänge der älteren.",
      tags: ["Releases", "Speicher", "Ausnahmen"],
    },
  },
  text: {
    Guides: "Anleitungen",
    "Walkthroughs for the jobs people use Gitea Mirror for. Each one says what to set up and what to expect, including the limits. For every setting, see the documentation.":
      "Schritt für Schritt durch die Aufgaben, für die Leute Gitea Mirror einsetzen. Jede Anleitung sagt, was du einrichten musst und was dich erwartet, auch wo die Grenzen liegen. Alle Einstellungen findest du in der [Dokumentation](/docs/).",
    "Missing a guide for your setup? Ask in the discussions or open a pull request.":
      "Fehlt eine Anleitung für dein Setup? [Frag in den Discussions](https://github.com/RayLabsHQ/gitea-mirror/discussions) oder öffne einen Pull Request.",
  },
};

export default translations;
