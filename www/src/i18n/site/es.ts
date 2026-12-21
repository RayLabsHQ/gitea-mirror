import type { SiteText } from './en';

const es: SiteText = {
  meta: {
    title: 'Gitea Mirror: copia de seguridad autoalojada de GitHub en Gitea o Forgejo',
    description:
      'Replica repositorios de GitHub, GitLab, Gitea, Forgejo, Gitee o de cualquier servidor git en tu propio Gitea o Forgejo, con incidencias, pull requests, lanzamientos, wikis y LFS. Gratis, de código abierto y listo para Docker y Helm.',
    keywords:
      'copia de seguridad de github, copia de seguridad autoalojada de github, github a gitea, gitlab a gitea, gitea mirror, réplica de forgejo, copia de seguridad de codeberg, réplica git, copia de seguridad de repositorios, recuperación ante desastres de github, copia de seguridad de github con docker, helm chart, git autoalojado',
    ogImageAlt:
      'Gitea Mirror. Tus repos. En tu servidor. Haz copias de seguridad de GitHub y GitLab en tu propio Gitea o Forgejo, junto a una captura del panel',
    featureList: [
      'Replicación programada en Gitea o Forgejo',
      'Orígenes GitHub, GitLab, Gitea, Forgejo, Gitee (beta) y URL de Git',
      'Incidencias, pull requests, lanzamientos, wikis y LFS',
      'Detección de force push con aprobación, o con instantáneas que puedes restaurar',
      'Notificaciones a ntfy, Apprise, Gotify o un webhook',
      'Réplicas push a GitHub y GitLab (beta)',
      'API REST, claves de API y un servidor MCP',
      'Instalación con Docker, Helm, Nix y Proxmox',
    ],
  },

  header: {
    home: 'Inicio de Gitea Mirror',
    mainNav: 'Navegación principal',
    nav: {
      coverage: 'Qué replica',
      install: 'Instalar',
      docs: 'Documentación',
      guides: 'Guías',
      compare: 'Comparar',
    },
    openMenu: 'Abrir menú',
    closeMenu: 'Cerrar menú',
    installWithDocker: 'Instalar con Docker',
    language: 'Idioma',
    lightMode: 'Cambiar a modo claro',
    darkMode: 'Cambiar a modo oscuro',
    github: 'Gitea Mirror en GitHub',
    githubStars: 'Gitea Mirror en GitHub, {stars} estrellas',
  },

  footer: {
    about: 'Replica repositorios de GitHub, GitLab, Gitea, Forgejo y Gitee en un servidor Gitea o Forgejo que tú controlas.',
    product: 'Producto',
    reference: 'Referencia',
    project: 'Proyecto',
    links: {
      documentation: 'Documentación',
      quickstart: 'Inicio rápido',
      guides: 'Guías',
      compare: 'Comparar',
      faq: 'Preguntas frecuentes',
      sources: 'Orígenes',
      destinations: 'Destinos',
      environment: 'Variables de entorno',
      api: 'API',
      mcp: 'Servidor MCP',
      github: 'GitHub',
      releases: 'Lanzamientos',
      discussions: 'Discusiones',
      issue: 'Reportar un problema',
    },
    license: '© {year} Gitea Mirror. Software libre bajo la [AGPL-3.0](https://github.com/RayLabsHQ/gitea-mirror/blob/main/LICENSE).',
    madeBy: 'Hecho por [RayLabs](https://raylabs.io)',
  },

  hero: {
    title: ['Tus repos.', 'En tu servidor.'],
    tagline: 'Haz copias de seguridad de GitHub y GitLab en tu propio Gitea o Forgejo.',
    lede: 'Gitea Mirror copia tus repositorios a un servidor que tú administras y los mantiene sincronizados según una programación. También trae wikis y LFS, incidencias y pull requests de GitHub, GitLab, Gitea y Forgejo, y lanzamientos de GitHub, Gitea y Forgejo.',
    install: 'Instalar con Docker',
    github: 'Ver en GitHub',
    license: 'Gratis y de código abierto bajo la AGPL-3.0.',
  },

  release: {
    latest: 'Último lanzamiento {tag}',
    latestAgo: 'Último lanzamiento {tag}, {when}',
    end: '.',
  },

  screens: {
    label: 'Páginas de la app',
    tabs: {
      dashboard: {
        label: 'Panel',
        short: 'Panel',
        alt: 'El panel: cuántos repositorios están replicados, cuándo fue la última sincronización, los repositorios con su estado y la actividad reciente',
      },
      repositories: {
        label: 'Repositorios',
        short: 'Repos',
        alt: 'La página Repositorios: cada repositorio con su destino, estado y hora de la última replicación, y un botón Sincronizar en cada fila',
      },
      organizations: {
        label: 'Organizaciones',
        short: 'Orgs',
        alt: 'La página Organizaciones: cada organización con su rol, origen, destino, número de repositorios y estado de réplica',
      },
      storage: {
        label: 'Almacenamiento',
        short: 'Espacio',
        alt: 'La página Almacenamiento: cuánto espacio ocupan las réplicas y de qué se compone, y cada repositorio con sus tamaños y una barra',
      },
      configuration: {
        label: 'Configuración',
        short: 'Config',
        alt: 'La página Configuración en su pestaña Conexiones: los orígenes desde los que se importan los repositorios y la conexión con Gitea',
      },
      activity: {
        label: 'Registro de actividad',
        short: 'Actividad',
        alt: 'El registro de actividad: una fila por ejecución, y una ejecución abierta con el repositorio que falló, su error y un botón para reintentar',
      },
    },
  },

  coverage: {
    title: 'Qué se replica',
    lede: 'El código siempre llega. Todo lo demás depende de lo que ofrezca la API del origen, así que aquí lo tienes por origen.',
    pullRequests:
      '**Los pull requests llegan como incidencias.** La API de Gitea no puede importar pull requests existentes, así que cada uno se convierte en una incidencia con su autor, ramas, commits y archivos modificados.',
    destinations:
      '**Destinos.** Gitea y Forgejo reciben réplicas pull con todo lo de la tabla. GitHub y GitLab, en beta, solo reciben ramas y tags, que se sobrescriben en cada sincronización.',
    sourcesLink: 'Detalles de cada origen',
    destinationsLink: 'Destinos',
    caption: 'Qué puede replicar cada origen',
    mirroredFrom: 'Replicado desde',
    rows: {
      code: { label: 'Código, ramas y tags', detail: '' },
      wiki: { label: 'Wiki', detail: '' },
      lfs: { label: 'Objetos LFS', detail: '' },
      releases: { label: 'Lanzamientos y sus archivos', detail: '' },
      issues: { label: 'Incidencias, etiquetas e hitos', detail: '' },
      pullRequests: { label: 'Pull requests', detail: 'copiados como incidencias' },
      organizations: { label: 'Organizaciones y repos con estrella', detail: '' },
      discovery: { label: 'Repositorios nuevos encontrados en cada sincronización', detail: '' },
      forcePush: { label: 'Detección de force push', detail: '' },
    },
    yes: 'Sí',
    no: 'No',
    beta: 'BETA',
    note: 'La columna Gitea, Forgejo también cubre Codeberg. Git URL es cualquier servidor que puedas clonar por http(s), en beta.',
  },

  protection: {
    title: 'Detecta el historial reescrito antes de sincronizar',
    lede: 'Un force push en GitHub puede eliminar commits. Una réplica normal lo sigue y el historial anterior se pierde. Antes de cada sincronización que ejecuta, Gitea Mirror compara el último commit de cada rama con GitHub. Si una rama retrocedió, divergió o desapareció, hace lo que hayas elegido.',
    modes: {
      smart: { name: 'Inteligente', note: 'Por defecto', body: 'Guarda la réplica actual como un git bundle y luego sincroniza.' },
      block: { name: 'Bloquear y aprobar', note: '', body: 'Retiene la sincronización hasta que la apruebes o la descartes.' },
      always: { name: 'Respaldar siempre', note: '', body: 'Toma una instantánea antes de cada sincronización, haya reescritura o no. Es la que más disco usa.' },
    },
    scope:
      'Cubre los orígenes de GitHub y las sincronizaciones que ejecuta Gitea Mirror. Gitea y Forgejo también actualizan cada réplica según su propia programación, y una reescritura que ellos traigan primero no se detecta. Un ajuste [desactiva esa programación](/docs/force-push-protection/#turning-off-giteas-own-schedule).',
    unchecked:
      'Si la comprobación no puede completarse, por un límite de solicitudes o un error de red, la sincronización sigue adelante. [Cómo funciona la detección](/docs/force-push-protection/)',
    alt: 'La tarjeta Protección contra actualizaciones destructivas en la app, con cuatro opciones para los force push en GitHub: Desactivado, Respaldar siempre, Inteligente y Bloquear y aprobar. Inteligente está seleccionada.',
    caption: 'El ajuste en la app, en Configuración, Automatización.',
    restore: {
      title: 'Recupera el historial anterior',
      body: 'Restaura una instantánea desde la app y sus ramas y etiquetas pasan a un repositorio privado nuevo, junto a la réplica. La réplica se queda como está, y el repositorio nuevo tiene Actions desactivado, así que nada del código antiguo se ejecuta por sí solo.',
      link: '[Restaurar una instantánea](/docs/force-push-protection/#restoring-a-snapshot)',
      alt: 'El diálogo Instantáneas de la app para un repositorio, con cuatro instantáneas. Cada una muestra la fecha, el tamaño, las ramas y etiquetas, el motivo y un botón Restaurar.',
      caption: 'Las instantáneas de un repositorio, abiertas desde su menú.',
    },
  },

  automation: {
    title: 'Se mantiene sincronizado solo',
    lede: 'Configúralo una vez. Después solo sabrás de él cuando algo te necesite.',
    items: {
      schedule: {
        title: 'Con una programación',
        body: 'Desde cada hora hasta una vez al día, a partir de la hora de inicio que elijas. Gitea también actualiza cada réplica en su propio intervalo.',
      },
      discovery: {
        title: 'Incluye repositorios nuevos',
        body: 'La importación automática encuentra repositorios nuevos en tus orígenes durante cada sincronización, y la replicación automática crea sus réplicas.',
      },
      restart: {
        title: 'Continúa tras un reinicio',
        body: 'Los trabajos interrumpidos por un reinicio o un fallo se reanudan cuando la app vuelve a arrancar, y una ejecución perdida mientras estaba caída se ejecuta en ese momento.',
      },
      alerts: {
        title: 'Te avisa cuando algo falla',
        body: 'Las sincronizaciones fallidas, y las réplicas que Gitea dejó de actualizar, pueden avisar a ntfy, Apprise, Gotify o tu propio webhook.',
      },
    },
    alt: 'La tarjeta Sincronización automática en la app: una programación diaria a las 22:00, con la importación y la replicación automáticas de repositorios nuevos activadas',
    caption: 'Sincronización automática, en Configuración, Automatización.',
  },

  cron: {
    title: '¿Por qué no una tarea cron con `git clone --mirror`?',
    lede: 'Para unos pocos repositorios en los que solo importa el código, un script basta. Esto es lo que te deja a ti.',
    topic: 'Tema',
    scriptColumn: 'Cron y `git clone --mirror`',
    appColumn: 'Gitea Mirror',
    scriptLabel: 'Script:',
    appLabel: 'Gitea Mirror:',
    rows: {
      discovery: {
        topic: 'Encontrar repositorios',
        script: 'Tú mantienes la lista y añades los repositorios nuevos a mano.',
        app: 'Con la importación automática activada, los repositorios nuevos de tus cuentas, organizaciones y estrellas se detectan en cada sincronización.',
      },
      metadata: {
        topic: 'Incidencias, pull requests, lanzamientos',
        script: 'Se quedan en el origen.',
        app: 'Se copian desde GitHub. Los lanzamientos también llegan desde Gitea y Forgejo.',
      },
      wikis: {
        topic: 'Wikis y LFS',
        script: 'Clones aparte y comandos extra.',
        app: 'Se replican con el repositorio.',
      },
      history: {
        topic: 'Historial reescrito',
        script: 'La siguiente ejecución sobrescribe tu copia.',
        app: 'Se comprueba en los orígenes de GitHub antes de cada sincronización que ejecuta: primero una instantánea, o la sincronización espera tu aprobación.',
      },
      failures: {
        topic: 'Fallos',
        script: 'Silenciosos, salvo que añadas alertas.',
        app: 'Se registran por repositorio, con alertas a ntfy, Apprise, Gotify o un webhook.',
      },
      browsing: {
        topic: 'Navegación',
        script: 'Un repositorio bare en disco.',
        app: 'La interfaz web de Gitea, la búsqueda y las URL de clonado.',
      },
      credentials: {
        topic: 'Credenciales',
        script: 'Tú decides dónde se guardan los tokens.',
        app: 'Cifradas en reposo con AES-256-GCM.',
      },
    },
  },

  also: {
    title: 'También en la app',
    groups: {
      organize: 'Organizar',
      connect: 'Conectar',
      run: 'Administrar',
    },
    items: {
      strategies: {
        title: 'Estrategias de réplica',
        body: 'Conserva los propietarios del origen, pon todo en una organización, pon todo bajo tu propia cuenta o combina ambas opciones.',
      },
      storage: {
        title: 'Página Almacenamiento',
        body: 'Cuánto espacio ocupa cada repositorio con sus lanzamientos, medido durante la sincronización.',
      },
      cleanup: {
        title: 'Limpieza',
        body: 'Decide qué pasa con las réplicas cuyo origen se eliminó: conservarlas, archivarlas o eliminarlas.',
      },
      releaseFiles: {
        title: 'Archivos de lanzamientos bajo control',
        body: 'Conserva las notas de cada lanzamiento, pero sube archivos solo de los más recientes, de forma global o por repositorio.',
      },
      push: {
        title: 'Réplicas push a GitHub o GitLab',
        body: 'Ten una segunda copia en otro servidor. Solo ramas y tags, en beta.',
      },
      api: {
        title: 'API REST y claves de API',
        body: 'Automatiza importaciones, réplicas y sincronizaciones con claves de acceso completo o de solo lectura.',
      },
      mcp: {
        title: 'Servidor MCP',
        body: 'Pregunta a Claude, Cursor u otro cliente MCP qué falló, e inicia sincronizaciones o reintentos.',
      },
      signIn: {
        title: 'Opciones de inicio de sesión',
        body: 'Correo y contraseña con doble factor, inicio de sesión único mediante OIDC o cabeceras de tu proxy inverso.',
      },
      settingsExport: {
        title: 'Exportar e importar la configuración',
        body: 'Descarga la configuración como archivo JSON y cárgala en una instancia nueva.',
      },
    },
  },

  install: {
    title: 'Instalación',
    lede: 'Gitea Mirror se ejecuta junto a tu servidor Gitea o Forgejo. Todo lo que viene después de la instalación se hace en el navegador.',
    before: 'Antes de empezar',
    needs: [
      'Un servidor Gitea o Forgejo al que puedas acceder, y un token de acceso para él.',
      'Un token para tu origen. En GitHub es un token clásico con `repo` y `read:org`.',
      'Gitea descarga el código por su cuenta, así que el servidor Gitea también necesita llegar a tu origen.',
    ],
    quickstart: 'Inicio rápido',
    tokens: 'Tokens y permisos',
  },

  installation: {
    label: 'Método de instalación',
    fromSource: 'Código fuente',
    copy: 'Copiar comando',
    copied: 'Copiado',
    copyFailed: 'No se pudo copiar. El comando está seleccionado: presiona Ctrl+C o ⌘C.',
    open: 'Abre http://localhost:4321',
    compose: {
      download: 'Descarga el archivo compose',
      start: 'Inícialo',
      openText:
        'Crea la primera cuenta, que será la de administrador, y luego añade tu origen y tu destino en la página Configuración.',
      note: 'Los datos se guardan en `./data`, junto al archivo. El contenedor se ejecuta como 1000:1000; define `PUID` y `PGID` si tu usuario es otro.',
    },
    docker: {
      start: 'Inicia el contenedor',
      openText:
        'Crea la primera cuenta, que será la de administrador. Detrás de un proxy inverso, define BETTER_AUTH_URL con la dirección que uses.',
      note: 'La imagen está compilada para amd64 y arm64 y se ejecuta con un usuario sin privilegios de root. Consulta [Docker](/docs/deployment/#docker) para un compose con todas las opciones.',
    },
    helm: {
      install: 'Instala el chart',
      reach: 'Accede a él',
      note: 'La versión del chart coincide con la de la app. Consulta [Helm](/docs/deployment/#kubernetes-with-helm) para los valores, el ingress y los secretos.',
    },
    nix: {
      run: 'Ejecútalo desde el flake',
      openText: 'Los secretos se generan y la base de datos se crea en el primer arranque.',
      note: 'Los datos van a `~/.local/share/gitea-mirror` salvo que definas `DATA_DIR`. Incluye un módulo de NixOS; consulta [Nix y NixOS](/docs/deployment/#nix-and-nixos).',
    },
    proxmox: {
      run: 'Ejecuta esto en la shell de Proxmox VE',
      note: 'El script crea y configura un contenedor LXC. Lo mantiene el proyecto [Proxmox VE Community Scripts](https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror).',
    },
    source: {
      build: 'Clona y compila',
      secrets: 'Define los dos secretos una vez y arranca',
      note: 'Necesita [Bun](https://bun.sh). Consulta [Bare metal con Bun](/docs/deployment/#bare-metal-with-bun) para ejecutarlo con systemd.',
    },
  },

  problems: {
    title: 'Por qué la gente lo usa',
    all: 'Todas las guías',
    items: {
      access: {
        title: 'Por si pierdes el acceso a GitHub',
        body: 'Las cuentas se bloquean, los tokens se filtran, las organizaciones se eliminan. Una copia en tu propio servidor conserva el código, las incidencias y los lanzamientos que de otro modo perderías con ellas.',
        link: 'Guía de copia de seguridad de GitHub',
      },
      depend: {
        title: 'Para conservar los proyectos de los que dependes',
        body: 'Los repositorios sobre los que construyes se archivan, se retiran o se reescriben. Replica las organizaciones y los proyectos con estrella en los que te apoyas, y sigue trabajando si desaparecen.',
        link: 'Guía de repositorios con estrella',
      },
      move: {
        title: 'Para pasarte a tu propio Gitea',
        body: 'Primero replícalo todo, mantenlo sincronizado mientras lo revisas y cambia cuando estés listo. En el origen no cambia nada.',
        link: 'Guía de migración',
      },
    },
  },

  faq: {
    title: 'Preguntas',
    lede: 'Las respuestas cortas. [Las preguntas frecuentes](/docs/faq/) tienen el resto.',
    items: [
      {
        q: '¿Es gratis?',
        a: 'Sí. Gitea Mirror es de código abierto bajo la AGPL-3.0 y no tiene versión de pago. Lo ejecutas tú, junto con el servidor Gitea o Forgejo en el que replica, en tu propio hardware.',
      },
      {
        q: '¿Necesito tener ya un servidor Gitea o Forgejo?',
        a: 'Sí. Gitea Mirror crea y gestiona réplicas en un servidor que ya tienes; no incluye uno. Ambos pueden ejecutarse en la misma máquina.',
      },
      {
        q: '¿Dónde acaba el código?',
        a: 'En Gitea o Forgejo, como repositorios réplica que puedes explorar y clonar como cualquier otro. Gitea Mirror guarda su configuración, el historial de trabajos y las instantáneas de force push, además de clones bare para los destinos push de GitHub o GitLab.',
      },
      {
        q: '¿Con qué frecuencia sincroniza?',
        a: 'Según la programación que definas, desde cada hora hasta una vez al día, o con cualquier intervalo o expresión cron mediante SCHEDULE_INTERVAL. Gitea y Forgejo también actualizan cada réplica en su propio intervalo, cada 8 horas por defecto.',
      },
      {
        q: '¿Funciona con GitHub Enterprise o con un GitLab autoalojado?',
        a: 'Sí. Escribe la dirección del servidor como URL de la instancia del origen. GitHub Enterprise Cloud con residencia de datos necesita la variable de entorno GH_API_URL.',
      },
      {
        q: '¿Está listo para uso empresarial?',
        a: 'Es un proyecto comunitario sin contrato de soporte ni SLA. Encaja en homelabs, desarrolladores independientes y equipos pequeños que se sienten cómodos administrando sus propios servicios.',
      },
    ],
  },

  closing: {
    title: 'Ejecútalo junto a tu Gitea',
    body: 'Inicia el contenedor, añade un token para tu origen y otro para tu destino, y elige qué replicar. Código abierto desde mayo de 2025, más de 190 lanzamientos, AGPL-3.0.',
    quickstart: 'Lee el inicio rápido',
    github: 'Ver en GitHub',
  },
};

export default es;
