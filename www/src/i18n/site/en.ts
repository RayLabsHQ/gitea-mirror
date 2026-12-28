/**
 * The site's own text in English: the header and footer every page shares,
 * and the home page. Every other language has a file of the same shape beside
 * this one.
 *
 * Inline marks, where a component allows them: [label](/path/) for a link,
 * `code` for code, **strong** for a bold lead-in. Paths stay English
 * (/use-cases/...); the components point them at the reader's language when
 * that page exists. {name} is filled in by the component.
 */
const en = {
  meta: {
    title: 'Gitea Mirror: Self-Hosted GitHub Backup to Gitea or Forgejo',
    description:
      'Mirror GitHub, GitLab, Gitea, Forgejo, Gitee and plain git repositories into your own Gitea or Forgejo, with issues, pull requests, releases, wikis and LFS. Free, open source, Docker and Helm ready.',
    keywords:
      'github backup, self-hosted github backup, github to gitea, gitlab to gitea, gitea mirror, forgejo mirror, codeberg backup, git mirror, repository backup, github disaster recovery, github backup docker, helm chart, self-hosted git',
    ogImageAlt:
      'Gitea Mirror. Your repos. On your server. Back up GitHub and GitLab to your own Gitea or Forgejo, next to a screenshot of the dashboard',
    featureList: [
      'Scheduled mirroring into Gitea or Forgejo',
      'GitHub, GitLab, Gitea, Forgejo, Gitee (beta) and Git URL sources',
      'Issues, pull requests, releases, wikis and LFS',
      'Force-push detection with approval, or snapshots you can restore',
      'Notifications to ntfy, Apprise, Gotify or a webhook',
      'Push mirrors to GitHub and GitLab (beta)',
      'REST API, API keys and an MCP server',
      'Docker, Helm, Nix and Proxmox installs',
    ],
  },

  header: {
    home: 'Gitea Mirror home',
    mainNav: 'Main',
    nav: {
      coverage: 'What it mirrors',
      install: 'Install',
      docs: 'Docs',
      guides: 'Guides',
      compare: 'Compare',
    },
    openMenu: 'Open menu',
    closeMenu: 'Close menu',
    installWithDocker: 'Install with Docker',
    language: 'Language',
    lightMode: 'Switch to light mode',
    darkMode: 'Switch to dark mode',
    github: 'Gitea Mirror on GitHub',
    githubStars: 'Gitea Mirror on GitHub, {stars} stars',
  },

  footer: {
    about: 'Mirrors GitHub, GitLab, Gitea, Forgejo and Gitee repositories into a Gitea or Forgejo server you control.',
    product: 'Product',
    reference: 'Reference',
    project: 'Project',
    links: {
      documentation: 'Documentation',
      quickstart: 'Quickstart',
      guides: 'Guides',
      compare: 'Compare',
      faq: 'FAQ',
      sources: 'Sources',
      destinations: 'Destinations',
      environment: 'Environment variables',
      api: 'API',
      mcp: 'MCP server',
      github: 'GitHub',
      releases: 'Releases',
      discussions: 'Discussions',
      issue: 'Report an issue',
    },
    license: '© {year} Gitea Mirror. Free software under the [AGPL-3.0](https://github.com/RayLabsHQ/gitea-mirror/blob/main/LICENSE).',
    madeBy: 'Made by [RayLabs](https://raylabs.io)',
  },

  hero: {
    title: ['Your repos.', 'On your server.'],
    tagline: 'Back up GitHub and GitLab to your own Gitea or Forgejo.',
    lede: 'Gitea Mirror copies your repositories to a server you run and keeps them in sync on a schedule. It also brings wikis and LFS, issues and pull requests from GitHub, GitLab, Gitea and Forgejo, and releases from GitHub, Gitea and Forgejo.',
    install: 'Install with Docker',
    github: 'View on GitHub',
    license: 'Free and open source under AGPL-3.0.',
  },

  release: {
    /** Before the page asks GitHub: {tag} is v and the version. */
    latest: 'Latest release {tag}',
    /** {when} is "2 days ago" in the page's language, from Intl.RelativeTimeFormat. */
    latestAgo: 'Latest release {tag}, {when}',
    end: '.',
  },

  screens: {
    label: 'Pages of the app',
    tabs: {
      dashboard: {
        label: 'Dashboard',
        short: 'Dashboard',
        alt: 'The dashboard: how many repositories are mirrored, when the last sync ran, the repositories with their status, and recent activity',
      },
      repositories: {
        label: 'Repositories',
        short: 'Repos',
        alt: 'The Repositories page: every repository with its destination, status and the time it was last checked, and a Sync button on each row',
      },
      organizations: {
        label: 'Organizations',
        short: 'Orgs',
        alt: 'The Organizations page: every organization with its role, source, destination, repository counts and mirror status',
      },
      storage: {
        label: 'Storage',
        short: 'Storage',
        alt: 'The Storage page: how much space the mirrors take and what it is made of, and every repository with its sizes and a bar',
      },
      configuration: {
        label: 'Configuration',
        short: 'Config',
        alt: 'The Configuration page on its Connections tab: the sources that repositories are imported from and the Gitea connection',
      },
      activity: {
        label: 'Activity Log',
        short: 'Activity',
        alt: 'The Activity Log: one row per run, and an opened run with the repository that failed, its error and a Retry button',
      },
    },
  },

  coverage: {
    title: 'What gets mirrored',
    lede: "The code always comes across. Everything else depends on what the source's API offers, so here it is per source.",
    pullRequests:
      "**Pull requests arrive as issues.** Gitea's API can't import existing pull requests, so each one becomes an issue that lists its author, branches, commits and changed files.",
    destinations:
      '**Destinations.** Gitea and Forgejo get pull mirrors with everything in the table. GitHub and GitLab, in beta, receive branches and tags only, overwritten on every sync.',
    sourcesLink: 'Details for each source',
    destinationsLink: 'Destinations',
    caption: 'What each source can mirror',
    mirroredFrom: 'Mirrored from',
    rows: {
      code: { label: 'Code, branches and tags', detail: '' },
      wiki: { label: 'Wiki', detail: '' },
      lfs: { label: 'LFS objects', detail: '' },
      releases: { label: 'Releases and their files', detail: '' },
      issues: { label: 'Issues, labels and milestones', detail: '' },
      pullRequests: { label: 'Pull requests', detail: 'copied as issues' },
      organizations: { label: 'Organizations and starred repos', detail: '' },
      discovery: { label: 'New repositories found on each sync', detail: '' },
      forcePush: { label: 'Force-push detection', detail: '' },
    },
    yes: 'Yes',
    no: 'No',
    beta: 'BETA',
    note: 'The Gitea, Forgejo column also covers Codeberg. Git URL means any host you can clone over http(s), in beta.',
  },

  protection: {
    title: 'Catch rewritten history before it syncs',
    lede: 'A force push on GitHub can drop commits. A plain mirror follows along and the old history is gone. Before each sync it runs, Gitea Mirror compares branch tips with GitHub. When a branch moved backwards, diverged or disappeared, it does what you chose.',
    // The mode names are the app's option names; they stay as the app shows them.
    modes: {
      smart: { name: 'Smart', note: 'Default', body: 'Saves the current mirror as a git bundle, then syncs.' },
      block: { name: 'Block & Approve', note: '', body: 'Holds the sync until you approve or dismiss it.' },
      always: { name: 'Always Backup', note: '', body: 'Takes a snapshot before every sync, rewrite or not. Uses the most disk.' },
    },
    scope:
      'It covers GitHub sources and the syncs Gitea Mirror runs. Gitea and Forgejo also pull each mirror on their own schedule, and a rewrite they pull first is not caught. One setting [turns that schedule off](/docs/force-push-protection/#turning-off-giteas-own-schedule).',
    unchecked:
      "If the check can't complete, because of a rate limit or a network error, the sync goes ahead. [How detection works](/docs/force-push-protection/)",
    alt: 'The Force-Push Protection card in the app, with four choices for force pushes on GitHub: Disabled, Always Backup, Smart and Block & Approve. Smart is selected.',
    caption: 'The setting in the app, under Configuration, Automation.',
    restore: {
      title: 'Get the old history back',
      body: 'Restore a snapshot from the app, and its branches and tags go into a new private repository next to the mirror. The mirror stays as it is, and Actions are off in the new repository, so nothing in the old code runs by itself.',
      link: '[Restoring a snapshot](/docs/force-push-protection/#restoring-a-snapshot)',
      alt: 'The Snapshots dialog in the app for one repository, with four snapshots. Each shows its date, size, branches and tags, why it was taken, and a Restore button.',
      caption: "A repository's snapshots, opened from its menu.",
    },
  },

  automation: {
    title: 'Keeps itself in sync',
    lede: 'Set it up once. After that you only hear from it when something needs you.',
    items: {
      schedule: {
        title: 'On a schedule',
        body: 'Every hour up to once a day, from a start time you pick. Gitea also refreshes each mirror on its own interval.',
      },
      discovery: {
        title: 'New repositories included',
        body: 'Auto-import finds new repositories on your sources during each sync, and auto-mirror creates their mirrors.',
      },
      restart: {
        title: 'Picks up after a restart',
        body: 'Jobs cut off by a restart or crash resume when the app starts again, and a run missed while it was down runs then.',
      },
      alerts: {
        title: 'Tells you when something fails',
        body: 'Failed syncs, and mirrors Gitea stopped updating, can alert ntfy, Apprise, Gotify or your own webhook.',
      },
    },
    alt: 'The Automatic Syncing card in the app: a daily schedule at 10 PM, with auto-import and auto-mirror of new repositories turned on',
    caption: 'Automatic syncing, under Configuration, Automation.',
  },

  cron: {
    title: 'Why not a cron job with `git clone --mirror`?',
    lede: 'For a handful of repositories where only the code matters, a script is fine. This is what it leaves to you.',
    topic: 'Topic',
    scriptColumn: 'Cron and `git clone --mirror`',
    appColumn: 'Gitea Mirror',
    scriptLabel: 'Script:',
    appLabel: 'Gitea Mirror:',
    rows: {
      discovery: {
        topic: 'Finding repositories',
        script: 'You keep the list and add new repositories by hand.',
        app: 'With auto-import on, new repositories in your accounts, organizations and stars are picked up on each sync.',
      },
      metadata: {
        topic: 'Issues, pull requests, releases',
        script: 'Stay on the source.',
        app: 'Copied from GitHub. Releases also come from Gitea and Forgejo.',
      },
      wikis: {
        topic: 'Wikis and LFS',
        script: 'Separate clones and extra commands.',
        app: 'Mirrored with the repository.',
      },
      history: {
        topic: 'Rewritten history',
        script: 'The next run overwrites your copy.',
        app: 'Checked on GitHub sources before each sync it runs: snapshot first, or hold the sync for your approval.',
      },
      failures: {
        topic: 'Failures',
        script: 'Silent unless you add alerting.',
        app: 'Logged per repository, with alerts to ntfy, Apprise, Gotify or a webhook.',
      },
      browsing: {
        topic: 'Browsing',
        script: 'A bare repository on disk.',
        app: "Gitea's web interface, search and clone URLs.",
      },
      credentials: {
        topic: 'Credentials',
        script: 'You decide where the tokens live.',
        app: 'Encrypted at rest with AES-256-GCM.',
      },
    },
  },

  also: {
    title: 'Also in the app',
    groups: {
      organize: 'Organize',
      connect: 'Connect',
      run: 'Run it',
    },
    items: {
      strategies: {
        title: 'Mirror strategies',
        body: "Keep the source's owners, put everything in one organization, put everything under your own account, or mix the two.",
      },
      storage: {
        title: 'Storage page',
        body: 'How much space each repository and its releases take, measured during sync.',
      },
      cleanup: {
        title: 'Cleanup',
        body: 'Decide what happens to mirrors whose source was deleted: keep, archive or remove them.',
      },
      releaseFiles: {
        title: 'Release files under control',
        body: 'Keep the notes of every release but upload files only for the newest few, globally or per repository.',
      },
      push: {
        title: 'Push to GitHub or GitLab',
        body: 'Keep a second copy on another host. Branches and tags only, in beta.',
      },
      api: {
        title: 'REST API and API keys',
        body: 'Script imports, mirrors and syncs with full access or read only keys.',
      },
      mcp: {
        title: 'MCP server',
        body: 'Ask Claude, Cursor or another MCP client what failed, and start syncs or retries.',
      },
      signIn: {
        title: 'Sign-in options',
        body: 'Email and password with two-factor, single sign-on through OIDC, or headers from your reverse proxy.',
      },
      settingsExport: {
        title: 'Settings export and import',
        body: 'Download the settings as a JSON file and load them into a new instance.',
      },
    },
  },

  install: {
    title: 'Install',
    lede: 'Gitea Mirror runs next to your Gitea or Forgejo server. Everything after the install happens in the browser.',
    before: 'Before you start',
    needs: [
      'A Gitea or Forgejo server you can reach, and an access token for it.',
      'A token for your source. On GitHub that is a classic token with `repo` and `read:org`.',
      'Gitea pulls the code itself, so the Gitea server needs to reach your source too.',
    ],
    quickstart: 'Quickstart',
    tokens: 'Tokens and permissions',
  },

  // The Installation tabs. Commands are not here: they read the same in every language.
  installation: {
    label: 'Install method',
    fromSource: 'From source',
    copy: 'Copy command',
    copied: 'Copied',
    copyFailed: "Couldn't copy it for you. The command is selected, press Ctrl+C or ⌘C.",
    open: 'Open http://localhost:4321',
    compose: {
      download: 'Download the compose file',
      start: 'Start it',
      openText:
        'Create the first account, which becomes the admin, then add your source and destination on the Configuration page.',
      note: 'Data lives in `./data` next to the file. The container runs as 1000:1000; set `PUID` and `PGID` if your user differs.',
    },
    docker: {
      start: 'Start the container',
      openText:
        'Create the first account, which becomes the admin. Behind a reverse proxy, set BETTER_AUTH_URL to the address you use.',
      note: 'The image is built for amd64 and arm64 and runs as a non-root user. See [Docker](/docs/deployment/#docker) for compose with every option.',
    },
    helm: {
      install: 'Install the chart',
      reach: 'Reach it',
      note: 'The chart version matches the app version. See [Helm](/docs/deployment/#kubernetes-with-helm) for values, ingress and secrets.',
    },
    nix: {
      run: 'Run it from the flake',
      openText: 'Secrets are generated and the database is created on first start.',
      note: 'Data goes to `~/.local/share/gitea-mirror` unless you set `DATA_DIR`. A NixOS module is included; see [Nix and NixOS](/docs/deployment/#nix-and-nixos).',
    },
    proxmox: {
      run: 'Run this in the Proxmox VE shell',
      note: 'The script creates and sets up an LXC container. It is maintained by the [Proxmox VE Community Scripts](https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror) project.',
    },
    source: {
      build: 'Clone and build',
      secrets: 'Set the two secrets once, then start',
      note: 'Needs [Bun](https://bun.sh). See [Bare metal with Bun](/docs/deployment/#bare-metal-with-bun) for running it under systemd.',
    },
  },

  problems: {
    title: 'Why people run it',
    all: 'All guides',
    items: {
      access: {
        title: 'In case you lose access to GitHub',
        body: 'Accounts get locked, tokens leak, organizations get deleted. A copy on your own server keeps the code, issues and releases you would otherwise lose with them.',
        link: 'GitHub backup guide',
      },
      depend: {
        title: 'To keep the projects you depend on',
        body: 'Repositories you build on get archived, taken down or rewritten. Mirror the organizations and starred projects you rely on, and keep working if they vanish.',
        link: 'Starred repositories guide',
      },
      move: {
        title: 'To move to your own Gitea',
        body: 'Mirror everything first, keep it in sync while you check it, and switch over when you are ready. Nothing changes on the source.',
        link: 'Migration guide',
      },
    },
  },

  faq: {
    title: 'Questions',
    lede: 'The short answers. [The FAQ](/docs/faq/) has the rest.',
    items: [
      {
        q: 'Is it free?',
        a: 'Yes. Gitea Mirror is open source under the AGPL-3.0 and has no paid tier. You run it, and the Gitea or Forgejo server it mirrors into, on your own hardware.',
      },
      {
        q: 'Do I need a Gitea or Forgejo server already?',
        a: 'Yes. Gitea Mirror creates and manages mirrors on a server you already run; it does not include one. Both can run on the same machine.',
      },
      {
        q: 'Where does the code end up?',
        a: 'In Gitea or Forgejo, as mirror repositories you can browse and clone like any other. Gitea Mirror itself keeps its settings, job history and any force-push snapshots, plus bare clones for GitHub or GitLab push targets.',
      },
      {
        q: 'How often does it sync?',
        a: 'On the schedule you set, from every hour to once a day, or any interval or cron expression through SCHEDULE_INTERVAL. Gitea and Forgejo also refresh each mirror on their own interval, 8 hours by default.',
      },
      {
        q: 'Does it work with GitHub Enterprise or a self-hosted GitLab?',
        a: 'Yes. Enter the server address as the instance URL of the source. GitHub Enterprise Cloud with data residency needs the GH_API_URL environment variable.',
      },
      {
        q: 'Is it ready for business use?',
        a: 'It is a community project with no support contract or SLA. It suits homelabs, independent developers and small teams who are comfortable running their own services.',
      },
    ],
  },

  closing: {
    title: 'Run it next to your Gitea',
    body: 'Start the container, add a token for your source and one for your destination, and pick what to mirror. Open source since May 2025, 190+ releases, AGPL-3.0.',
    quickstart: 'Read the quickstart',
    github: 'View on GitHub',
  },
};

export type SiteText = typeof en;

export default en;
