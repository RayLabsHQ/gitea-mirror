import type { UseCaseTranslations } from "./types";

const translations: UseCaseTranslations = {
  title: "Casos de uso de Gitea Mirror",
  description:
    "Guías paso a paso para hacer copias de seguridad y migrar repositorios con Gitea Mirror: orígenes GitHub, GitLab y Codeberg, Helm, Proxmox, Unraid y la API.",
  groups: {
    "Backing up": "Copias de seguridad",
    "Other sources and destinations": "Otros orígenes y destinos",
    "Moving to your own server": "Migración a tu propio servidor",
    "Installing and running": "Instalación y puesta en marcha",
  },
  cases: {
    "backup-github-repositories": {
      title: "Copias de seguridad de repositorios de GitHub",
      summary:
        "Replica continuamente repositorios de GitHub en un Gitea autoalojado para que tus proyectos personales estén a salvo incluso cuando GitHub falla.",
      painPoint:
        "Quienes tienen un homelab dependen de que GitHub esté disponible, pero quieren copias de seguridad locales que conserven el historial, los metadatos y los archivos LFS.",
      outcome:
        "Las sincronizaciones automáticas capturan todo el historial del repositorio, los metadatos y el almacenamiento de archivos, para que siempre tengas una copia local al día.",
      tags: ["Redundancia", "Sincronización continua", "Homelab"],
    },
    "deploy-with-helm-chart": {
      title: "Desplegar con el chart de Helm",
      summary:
        "Instala el proyecto en Kubernetes con unos pocos comandos usando el chart de Helm mantenido, para que tu réplica de copias de seguridad funcione sin descanso.",
      painPoint:
        "Quienes autoalojan quieren copias de seguridad de Git reproducibles sin escribir a mano manifiestos para cada clúster o cada actualización.",
      outcome:
        "Unos values de Helm versionados recogen la configuración de las copias de seguridad, así que volver a desplegar y actualizar es rápido, scriptable y de bajo riesgo.",
      tags: ["Kubernetes", "Helm", "Homelab"],
    },
    "proxmox-lxc-homelab": {
      title: "Ponerlo en marcha en Proxmox LXC",
      summary:
        "Ejecuta el script de una línea de Proxmox VE para lanzar gitea-mirror dentro de un contenedor LXC ajustado para las copias de seguridad de tu laboratorio.",
      painPoint:
        "Quienes tienen un homelab con Proxmox quieren una copia de seguridad de Git repetible sin montar a mano contenedores, volúmenes y servicios.",
      outcome:
        "El script de la comunidad crea el contenedor, instala Bun y configura la persistencia, así que la réplica funciona a los pocos minutos de arrancar.",
      tags: ["Proxmox", "Automatización", "Homelab"],
    },
    "sync-github-to-self-hosted-gitea": {
      title: "Sincronizar GitHub con un Gitea autoalojado",
      summary:
        "Mantén réplicas continuas para que el Gitea de tu homelab vaya al mismo paso que GitHub sin hacer pull a mano.",
      painPoint:
        "Quienes trastean quieren mantener sincronizado un Gitea local, pero las tareas cron con `git pull --mirror` fallan con los metadatos y los repositorios nuevos.",
      outcome:
        "Gitea Mirror descubre los repositorios automáticamente, sincroniza los metadatos y respeta los intervalos, para que tu copia en la red local coincida con el original cada hora.",
      tags: ["Sincronización continua", "Autoalojado", "Homelab"],
    },
    "preserve-github-history": {
      title: "Conservar el historial de GitHub para siempre",
      summary:
        "Archiva el historial de commits, las incidencias y los lanzamientos en Gitea para que tus proyectos personales sobrevivan a cuentas eliminadas o repositorios borrados.",
      painPoint:
        "A quien archiva en su homelab le preocupa que un cambio en un servicio en la nube borre años de trabajo, pero las exportaciones manuales se dejan los metadatos y los archivos LFS.",
      outcome:
        "Las réplicas programadas capturan todo el historial con instantáneas de los metadatos, y te dan un archivo aislado que controlas tú.",
      tags: ["Archivo", "Metadatos", "Homelab"],
    },
    "github-backup-automation": {
      title: "Automatizar las copias de seguridad de GitHub",
      summary:
        "Sustituye los scripts frágiles por programaciones basadas en reglas, comprobaciones de estado y avisos que mantienen fiables tus copias de seguridad de Git.",
      painPoint:
        "Las tareas cron y los scripts de shell fallan sin avisar, y te dejan réplicas desactualizadas justo cuando más necesitas restaurar.",
      outcome:
        "Gitea Mirror sigue el estado de cada sincronización, reintenta los fallos y expone endpoints de estado para que puedas fiarte de cada copia de seguridad.",
      tags: ["Automatización", "Observabilidad", "Homelab"],
    },
    "starred-repos-collection": {
      title: "Crear una colección de repositorios con estrella",
      summary:
        "Replica los proyectos de GitHub con estrella en tu propia biblioteca de Gitea para que tus favoritos sigan disponibles aunque desaparezca el original.",
      painPoint:
        "Quien colecciona marca con estrella docenas de repositorios, pero los pierde cuando sus propietarios los borran o los renombran, y no tiene ninguna copia sin conexión.",
      outcome:
        "La colección de estrellas lleva cada estrella a una organización de Gitea dedicada, con los metadatos intactos, para trastear con ellos a largo plazo.",
      tags: ["Selección", "Automatización", "Homelab"],
    },
    "vendor-lock-in-prevention": {
      title: "Prepararse para dejar GitHub",
      summary:
        "Mantén una réplica siempre al día para poder pasar de GitHub a herramientas autoalojadas cuando cambien las políticas.",
      painPoint:
        "A quienes desarrollan por su cuenta les preocupan los precios, los cambios de autenticación o las condiciones de servicio, pero no tienen una alternativa activa a la que cambiar al instante.",
      outcome:
        "Con réplicas continuas puedes apuntar el DNS a Gitea, seguir trabajando en local y evaluar alternativas sin interrupciones.",
      tags: ["Independencia del proveedor", "Continuidad", "Homelab"],
    },
    "migrate-github-to-gitea": {
      title: "Migrar de GitHub a Gitea",
      summary:
        "Lleva repositorios, incidencias, pull requests, lanzamientos y wikis a un Gitea autoalojado usando las dos plataformas en paralelo hasta que el cambio se asiente.",
      painPoint:
        "Las migraciones de una sola vez copian el código y pierden todo lo demás, así que los equipos vuelven a GitHub en pocas semanas.",
      outcome:
        "Una réplica que se actualiza continuamente lleva el proyecto entero, y te deja cambiar la plataforma principal solo cuando las lecturas y la CI ya viven en Gitea.",
      tags: ["Migración", "Autoalojado", "Metadatos"],
    },
    "mirror-git-lfs-repositories": {
      title: "Replicar repositorios con Git LFS",
      summary:
        "Trae los objetos LFS junto con tus réplicas, y desactiva LFS por repositorio cuando un almacén LFS roto bloquea toda la migración.",
      painPoint:
        "Un repositorio con objetos LFS que faltan hace fallar toda su migración a Gitea, y un interruptor global de LFS obliga a elegir entre todo o nada.",
      outcome:
        "Los ajustes por repositorio replican el contenido LFS donde funciona y lo omiten donde no, para que ningún repositorio se quede atrás.",
      tags: ["Git LFS", "Ajustes por repositorio", "Solución de problemas"],
    },
    "github-api-rate-limits": {
      title: "Sobrevivir a los límites de solicitudes de la API de GitHub",
      summary:
        "Entiende qué significa para la replicación el presupuesto de 5000 solicitudes por hora y por qué las solicitudes condicionales hacen que sincronizar a menudo sea casi gratis.",
      painPoint:
        "Las sincronizaciones con muchos metadatos en cientos de repositorios pueden agotar el presupuesto por hora de la API y bloquear las herramientas de réplica ingenuas.",
      outcome:
        "Las solicitudes condicionales basadas en ETag convierten las respuestas sin cambios en 304 gratuitos, así que el coste de sincronizar depende de lo que cambió y no de cada cuánto compruebas.",
      tags: ["API de GitHub", "Rendimiento", "Programación"],
    },
    "mirror-github-issues-pull-requests": {
      title: "Replicar incidencias y pull requests",
      summary:
        "Lleva a Gitea los hilos de las incidencias, las conversaciones de revisión, los lanzamientos y las wikis, convertidos con honestidad donde las plataformas difieren.",
      painPoint:
        "Los clones conservan los commits pero pierden el historial de incidencias y pull requests, que es donde vive el conocimiento real del proyecto.",
      outcome:
        "Las incidencias llegan como incidencias nativas de Gitea y los pull requests se convierten en registros etiquetados y fáciles de buscar, con los commits y el estado de fusión intactos.",
      tags: ["Metadatos", "Incidencias", "Pull requests"],
    },
    "unraid-github-backup": {
      title: "Copias de seguridad de GitHub en Unraid",
      summary:
        "Instala la plantilla de Unraid, apúntala al contenedor de Gitea que ya tienes y suma las copias de seguridad de GitHub a tu rutina de appdata.",
      painPoint:
        "Quienes usan Unraid tienen el hardware y Gitea en marcha, pero montar a mano las copias de seguridad de GitHub implica scripts y tareas cron.",
      outcome:
        "La plantilla solo necesita un puerto y una carpeta de appdata, y el contenedor genera sus propios secretos, así que las copias de seguridad programadas y con descubrimiento automático se ejecutan en el NAS que ya gestionas.",
      tags: ["Unraid", "Docker", "Homelab"],
    },
    "mirror-gitlab-to-gitea": {
      title: "Replicar proyectos de GitLab en Gitea",
      summary:
        "Apunta el origen a gitlab.com o a tu propio GitLab y mantén los proyectos, grupos y subgrupos replicados en Gitea según una programación.",
      painPoint:
        "Los proyectos que viven en GitLab quedaban fuera del alcance de una herramienta que solo hablaba con GitHub, y las réplicas pull hechas a mano no detectan los proyectos nuevos.",
      outcome:
        "Los proyectos de GitLab se descubren mediante la API, se replican con ramas, tags, wiki y LFS, y se mantienen sincronizados como cualquier repositorio de GitHub.",
      tags: ["GitLab", "Orígenes"],
    },
    "backup-codeberg-forgejo-repositories": {
      title: "Copias de seguridad de repositorios de Codeberg y Forgejo",
      summary:
        "Usa como origen una instancia de Gitea o Forgejo, Codeberg incluido, y Forgejo como destino con nombre propio para la dirección contraria.",
      painPoint:
        "El código en Codeberg o en un segundo Gitea no tenía cabida en una rutina de copias de seguridad solo para GitHub, y Forgejo tenía que hacerse pasar por Gitea.",
      outcome:
        "Cualquier servidor Gitea o Forgejo puede ser el origen, Forgejo es un destino por derecho propio y cada fila recuerda dónde se replicó.",
      tags: ["Codeberg", "Forgejo"],
    },
    "mirror-to-github-or-gitlab": {
      title: "Replicar repositorios en GitHub o GitLab",
      summary:
        "Haz de GitHub o GitLab el destino (beta): el motor de push mantiene un clon bare y hace push de las ramas y los tags con force y prune en cada sincronización.",
      painPoint:
        "GitHub no tiene una API de réplica pull y GitLab reserva la suya para un plan de pago, así que tener una copia en un servicio alojado suponía scripts y cron.",
      outcome:
        "Los repositorios se crean en el destino, se sobrescriben para coincidir con el origen en cada sincronización, y la limpieza los archiva o elimina mediante la API del servidor.",
      tags: ["Motor de push", "GitHub", "GitLab"],
    },
    "automate-mirrors-with-the-api": {
      title: "Automatizar réplicas con la API",
      summary:
        "Crea una clave de API, añade un repositorio e inicia una réplica desde un script o un trabajo de CI, y consulta el estado sin abrir el panel.",
      painPoint:
        "Los repositorios nuevos esperaban a la siguiente importación programada, y los pipelines no tenían forma de pedir a la réplica que se pusiera al día.",
      outcome:
        "Una clave en la cabecera x-api-key controla todos los endpoints que usa la interfaz, con caducidad y revocación desde la página de configuración.",
      tags: ["API", "CI/CD", "Automatización"],
    },
    "adopt-existing-gitea-mirrors": {
      title: "Adoptar réplicas de Gitea existentes",
      summary:
        "Conciliar con el destino compara Gitea con la base de datos, adopta las réplicas creadas a mano o con una herramienta anterior y restablece las filas cuya réplica ya no existe.",
      painPoint:
        "Una réplica sin fila en la base de datos es invisible para la sincronización y la limpieza, y una base de datos restaurada lista repositorios que ya están ahí.",
      outcome:
        "Una simulación reparte el destino en cuatro grupos, y las dos correcciones opcionales vuelven a alinear filas y réplicas sin eliminar nada.",
      tags: ["Conciliación", "Recuperación", "Mantenimiento"],
    },
    "control-release-asset-storage": {
      title: "Controlar el espacio de los archivos de lanzamiento",
      summary:
        "Conserva las notas de todos los lanzamientos replicados, pero sube los binarios solo de los más recientes, de forma global o por organización y repositorio.",
      painPoint:
        "Un proyecto que publica builds para cinco plataformas cada dos semanas convierte la réplica de lanzamientos en gigabytes de instaladores que nadie va a ejecutar.",
      outcome:
        "Dos límites independientes deciden cuántos lanzamientos existen en Gitea y cuántos de ellos llevan archivos, y un interruptor opcional también elimina los adjuntos de los más antiguos.",
      tags: ["Lanzamientos", "Almacenamiento", "Ajustes por repositorio"],
    },
  },
  text: {
    Guides: "Guías",
    "Walkthroughs for the jobs people use Gitea Mirror for. Each one says what to set up and what to expect, including the limits. For every setting, see the documentation.":
      "Guías para las tareas en las que se usa Gitea Mirror. Cada una explica qué configurar y qué esperar, límites incluidos. Para todos los ajustes, consulta la [documentación](/docs/).",
    "Missing a guide for your setup? Ask in the discussions or open a pull request.":
      "¿Falta una guía para tu caso? [Pregunta en las discusiones](https://github.com/RayLabsHQ/gitea-mirror/discussions) o abre un pull request.",
  },
};

export default translations;
