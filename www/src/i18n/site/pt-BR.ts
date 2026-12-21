import type { SiteText } from './en';

const ptBR: SiteText = {
  meta: {
    title: 'Gitea Mirror: backup auto-hospedado do GitHub no Gitea ou Forgejo',
    description:
      'Espelhe repositórios do GitHub, GitLab, Gitea, Forgejo, Gitee e git puro no seu próprio Gitea ou Forgejo, com issues, pull requests, releases, wikis e LFS. Gratuito, de código aberto, pronto para Docker e Helm.',
    keywords:
      'backup do github, backup auto-hospedado do github, github para gitea, gitlab para gitea, gitea mirror, espelho forgejo, backup do codeberg, espelho git, backup de repositórios, recuperação de desastres github, backup do github com docker, helm chart, git auto-hospedado',
    ogImageAlt:
      'Gitea Mirror. Seus repos. No seu servidor. Faça backup do GitHub e do GitLab no seu próprio Gitea ou Forgejo, ao lado de uma captura de tela do painel',
    featureList: [
      'Espelhamento agendado para Gitea ou Forgejo',
      'Origens GitHub, GitLab, Gitea, Forgejo, Gitee (beta) e Git URL',
      'Issues, pull requests, releases, wikis e LFS',
      'Detecção de force push com aprovação, ou snapshots que você pode restaurar',
      'Notificações para ntfy, Apprise, Gotify ou um webhook',
      'Espelhos push para GitHub e GitLab (beta)',
      'API REST, chaves de API e um servidor MCP',
      'Instalação com Docker, Helm, Nix e Proxmox',
    ],
  },

  header: {
    home: 'Página inicial do Gitea Mirror',
    mainNav: 'Navegação principal',
    nav: {
      coverage: 'O que espelha',
      install: 'Instalar',
      docs: 'Documentação',
      guides: 'Guias',
      compare: 'Comparar',
    },
    openMenu: 'Abrir menu',
    closeMenu: 'Fechar menu',
    installWithDocker: 'Instalar com Docker',
    language: 'Idioma',
    lightMode: 'Mudar para o modo claro',
    darkMode: 'Mudar para o modo escuro',
    github: 'Gitea Mirror no GitHub',
    githubStars: 'Gitea Mirror no GitHub, {stars} estrelas',
  },

  footer: {
    about: 'Espelha repositórios do GitHub, GitLab, Gitea, Forgejo e Gitee em um servidor Gitea ou Forgejo que você controla.',
    product: 'Produto',
    reference: 'Referência',
    project: 'Projeto',
    links: {
      documentation: 'Documentação',
      quickstart: 'Início rápido',
      guides: 'Guias',
      compare: 'Comparar',
      faq: 'Perguntas frequentes',
      sources: 'Origens',
      destinations: 'Destinos',
      environment: 'Variáveis de ambiente',
      api: 'API',
      mcp: 'Servidor MCP',
      github: 'GitHub',
      releases: 'Releases',
      discussions: 'Discussões',
      issue: 'Relatar um problema',
    },
    license: '© {year} Gitea Mirror. Software livre sob a [AGPL-3.0](https://github.com/RayLabsHQ/gitea-mirror/blob/main/LICENSE).',
    madeBy: 'Feito por [RayLabs](https://raylabs.io)',
  },

  hero: {
    title: ['Seus repos.', 'No seu servidor.'],
    tagline: 'Faça backup do GitHub e do GitLab no seu próprio Gitea ou Forgejo.',
    lede: 'O Gitea Mirror copia seus repositórios para um servidor que você administra e os mantém sincronizados conforme um agendamento. Ele também traz wikis e LFS, issues e pull requests do GitHub, GitLab, Gitea e Forgejo, e releases do GitHub, Gitea e Forgejo.',
    install: 'Instalar com Docker',
    github: 'Ver no GitHub',
    license: 'Gratuito e de código aberto sob a AGPL-3.0.',
  },

  release: {
    latest: 'Última release {tag}',
    latestAgo: 'Última release {tag}, {when}',
    end: '.',
  },

  screens: {
    label: 'Páginas do aplicativo',
    tabs: {
      dashboard: {
        label: 'Painel',
        short: 'Painel',
        alt: 'O painel: quantos repositórios estão espelhados, quando a última sincronização rodou, os repositórios com seus status e a atividade recente',
      },
      repositories: {
        label: 'Repositórios',
        short: 'Repos',
        alt: 'A página Repositórios: cada repositório com seu destino, status e horário do último espelhamento, e um botão Sincronizar em cada linha',
      },
      organizations: {
        label: 'Organizações',
        short: 'Orgs',
        alt: 'A página Organizações: cada organização com sua função, origem, destino, contagem de repositórios e status do espelho',
      },
      storage: {
        label: 'Armazenamento',
        short: 'Espaço',
        alt: 'A página Armazenamento: quanto espaço os espelhos ocupam e do que ele é feito, e cada repositório com seus tamanhos e uma barra',
      },
      configuration: {
        label: 'Configuração',
        short: 'Config',
        alt: 'A página Configuração na aba Conexões: as origens de onde os repositórios são importados e a conexão com o Gitea',
      },
      activity: {
        label: 'Registro de atividades',
        short: 'Atividade',
        alt: 'O Registro de atividades: uma linha por execução, e uma execução aberta com o repositório que falhou, o erro e um botão para tentar de novo',
      },
    },
  },

  coverage: {
    title: 'O que é espelhado',
    lede: 'O código sempre vem junto. Todo o resto depende do que a API da origem oferece, então aqui está, por origem.',
    pullRequests:
      '**Pull requests chegam como issues.** A API do Gitea não consegue importar pull requests existentes, então cada um vira uma issue que lista o autor, os branches, os commits e os arquivos alterados.',
    destinations:
      '**Destinos.** Gitea e Forgejo recebem espelhos pull com tudo o que está na tabela. GitHub e GitLab, em beta, recebem apenas branches e tags, sobrescritos a cada sincronização.',
    sourcesLink: 'Detalhes de cada origem',
    destinationsLink: 'Destinos',
    caption: 'O que cada origem pode espelhar',
    mirroredFrom: 'Espelhado de',
    rows: {
      code: { label: 'Código, branches e tags', detail: '' },
      wiki: { label: 'Wiki', detail: '' },
      lfs: { label: 'Objetos LFS', detail: '' },
      releases: { label: 'Releases e seus arquivos', detail: '' },
      issues: { label: 'Issues, etiquetas e marcos', detail: '' },
      pullRequests: { label: 'Pull requests', detail: 'copiados como issues' },
      organizations: { label: 'Organizações e repositórios com estrela', detail: '' },
      discovery: { label: 'Novos repositórios encontrados a cada sincronização', detail: '' },
      forcePush: { label: 'Detecção de force push', detail: '' },
    },
    yes: 'Sim',
    no: 'Não',
    beta: 'BETA',
    note: 'A coluna Gitea, Forgejo também cobre o Codeberg. Git URL significa qualquer host que você consiga clonar por http(s), em beta.',
  },

  protection: {
    title: 'Detecte histórico reescrito antes de sincronizar',
    lede: 'Um force push no GitHub pode descartar commits. Um espelho comum vai junto e o histórico antigo se perde. Antes de cada sincronização que executa, o Gitea Mirror compara as pontas dos branches com o GitHub. Quando um branch voltou para trás, divergiu ou sumiu, ele faz o que você escolheu.',
    modes: {
      smart: { name: 'Inteligente', note: 'Padrão', body: 'Salva o espelho atual como um git bundle e depois sincroniza.' },
      block: { name: 'Bloquear e aprovar', note: '', body: 'Segura a sincronização até você aprovar ou descartar.' },
      always: {
        name: 'Sempre fazer backup',
        note: '',
        body: 'Tira um snapshot antes de toda sincronização, com ou sem reescrita. É o que mais usa disco.',
      },
    },
    scope:
      'Cobre origens do GitHub e as sincronizações que o Gitea Mirror executa. O Gitea e o Forgejo também puxam cada espelho no próprio agendamento, e uma reescrita que eles puxarem primeiro não é detectada. Uma opção [desativa esse agendamento](/docs/force-push-protection/#turning-off-giteas-own-schedule).',
    unchecked:
      'Se a verificação não puder ser concluída, por causa de um limite de requisições ou de um erro de rede, a sincronização acontece mesmo assim. [Como a detecção funciona](/docs/force-push-protection/)',
    alt: 'O cartão Proteção contra atualizações destrutivas no aplicativo, com quatro opções para force pushes no GitHub: Desativado, Sempre fazer backup, Inteligente e Bloquear e aprovar. A opção Inteligente está selecionada.',
    caption: 'A opção no aplicativo, em Configuração, Automação.',
    restore: {
      title: 'Traga o histórico antigo de volta',
      body: 'Restaure um snapshot pelo aplicativo, e os branches e as tags dele vão para um novo repositório privado ao lado do espelho. O espelho fica como está, e o Actions vem desativado no novo repositório, então nada do código antigo roda sozinho.',
      link: '[Restaurar um snapshot](/docs/force-push-protection/#restoring-a-snapshot)',
      alt: 'A janela Snapshots do aplicativo para um repositório, com quatro snapshots. Cada um mostra a data, o tamanho, os branches e as tags, o motivo e um botão Restaurar.',
      caption: 'Os snapshots de um repositório, abertos pelo menu dele.',
    },
  },

  automation: {
    title: 'Sincroniza sozinho',
    lede: 'Configure uma vez. Depois disso, você só tem notícias dele quando algo precisa da sua atenção.',
    items: {
      schedule: {
        title: 'Com agendamento',
        body: 'De uma vez por hora até uma vez por dia, a partir de um horário de início que você escolhe. O Gitea também atualiza cada espelho no próprio intervalo.',
      },
      discovery: {
        title: 'Novos repositórios incluídos',
        body: 'A importação automática encontra novos repositórios nas suas origens a cada sincronização, e o espelhamento automático cria os espelhos deles.',
      },
      restart: {
        title: 'Retoma após reiniciar',
        body: 'Tarefas interrompidas por uma reinicialização ou um travamento continuam quando o aplicativo inicia de novo, e uma execução perdida enquanto ele estava parado roda nesse momento.',
      },
      alerts: {
        title: 'Avisa quando algo falha',
        body: 'Sincronizações com falha, e espelhos que o Gitea parou de atualizar, podem gerar alertas no ntfy, Apprise, Gotify ou no seu próprio webhook.',
      },
    },
    alt: 'O cartão Sincronização automática no aplicativo: um agendamento diário às 22h, com a importação automática e o espelhamento automático de novos repositórios ativados',
    caption: 'Sincronização automática, em Configuração, Automação.',
  },

  cron: {
    title: 'Por que não uma tarefa cron com `git clone --mirror`?',
    lede: 'Para alguns poucos repositórios em que só o código importa, um script resolve. Isto é o que ele deixa por sua conta.',
    topic: 'Tópico',
    scriptColumn: 'Cron e `git clone --mirror`',
    appColumn: 'Gitea Mirror',
    scriptLabel: 'Script:',
    appLabel: 'Gitea Mirror:',
    rows: {
      discovery: {
        topic: 'Encontrar repositórios',
        script: 'Você mantém a lista e adiciona novos repositórios à mão.',
        app: 'Com a importação automática ativada, novos repositórios nas suas contas, organizações e estrelas entram a cada sincronização.',
      },
      metadata: {
        topic: 'Issues, pull requests, releases',
        script: 'Ficam na origem.',
        app: 'Copiados do GitHub. Releases também vêm do Gitea e do Forgejo.',
      },
      wikis: {
        topic: 'Wikis e LFS',
        script: 'Clones separados e comandos extras.',
        app: 'Espelhados junto com o repositório.',
      },
      history: {
        topic: 'Histórico reescrito',
        script: 'A próxima execução sobrescreve sua cópia.',
        app: 'Verificado em origens do GitHub antes de cada sincronização que ele executa: primeiro um snapshot, ou a sincronização fica retida até a sua aprovação.',
      },
      failures: {
        topic: 'Falhas',
        script: 'Silenciosas, a menos que você adicione alertas.',
        app: 'Registradas por repositório, com alertas para ntfy, Apprise, Gotify ou um webhook.',
      },
      browsing: {
        topic: 'Navegação',
        script: 'Um repositório bare no disco.',
        app: 'A interface web do Gitea, a busca e as URLs de clone.',
      },
      credentials: {
        topic: 'Credenciais',
        script: 'Você decide onde os tokens ficam.',
        app: 'Criptografadas em repouso com AES-256-GCM.',
      },
    },
  },

  also: {
    title: 'Também no aplicativo',
    groups: {
      organize: 'Organizar',
      connect: 'Conectar',
      run: 'Operar',
    },
    items: {
      strategies: {
        title: 'Estratégias de espelhamento',
        body: 'Mantenha os proprietários da origem, coloque tudo em uma organização, coloque tudo na sua própria conta ou combine as duas coisas.',
      },
      storage: {
        title: 'Página Armazenamento',
        body: 'Quanto espaço cada repositório e suas releases ocupam, medido durante a sincronização.',
      },
      cleanup: {
        title: 'Limpeza',
        body: 'Decida o que acontece com espelhos cuja origem foi excluída: manter, arquivar ou remover.',
      },
      releaseFiles: {
        title: 'Arquivos de release sob controle',
        body: 'Mantenha as notas de cada release, mas envie arquivos só das mais recentes, globalmente ou por repositório.',
      },
      push: {
        title: 'Push para GitHub ou GitLab',
        body: 'Mantenha uma segunda cópia em outro host. Apenas branches e tags, em beta.',
      },
      api: {
        title: 'API REST e chaves de API',
        body: 'Automatize importações, espelhamentos e sincronizações com chaves de acesso total ou somente leitura.',
      },
      mcp: {
        title: 'Servidor MCP',
        body: 'Pergunte ao Claude, ao Cursor ou a outro cliente MCP o que falhou, e inicie sincronizações ou novas tentativas.',
      },
      signIn: {
        title: 'Opções de login',
        body: 'E-mail e senha com autenticação em dois fatores, login único via OIDC ou cabeçalhos do seu proxy reverso.',
      },
      settingsExport: {
        title: 'Exportar e importar configurações',
        body: 'Baixe as configurações como um arquivo JSON e carregue-as em uma nova instância.',
      },
    },
  },

  install: {
    title: 'Instalação',
    lede: 'O Gitea Mirror roda ao lado do seu servidor Gitea ou Forgejo. Tudo depois da instalação acontece no navegador.',
    before: 'Antes de começar',
    needs: [
      'Um servidor Gitea ou Forgejo que você consiga acessar, e um token de acesso para ele.',
      'Um token para a sua origem. No GitHub, é um token clássico com `repo` e `read:org`.',
      'O próprio Gitea puxa o código, então o servidor Gitea também precisa alcançar a sua origem.',
    ],
    quickstart: 'Início rápido',
    tokens: 'Tokens e permissões',
  },

  installation: {
    label: 'Método de instalação',
    fromSource: 'Do código-fonte',
    copy: 'Copiar comando',
    copied: 'Copiado',
    copyFailed: 'Não foi possível copiar para você. O comando está selecionado, pressione Ctrl+C ou ⌘C.',
    open: 'Abra http://localhost:4321',
    compose: {
      download: 'Baixe o arquivo compose',
      start: 'Inicie',
      openText:
        'Crie a primeira conta, que se torna a de administrador, e depois adicione sua origem e seu destino na página Configuração.',
      note: 'Os dados ficam em `./data`, ao lado do arquivo. O contêiner roda como 1000:1000; defina `PUID` e `PGID` se o seu usuário for diferente.',
    },
    docker: {
      start: 'Inicie o contêiner',
      openText:
        'Crie a primeira conta, que se torna a de administrador. Atrás de um proxy reverso, defina BETTER_AUTH_URL com o endereço que você usa.',
      note: 'A imagem é gerada para amd64 e arm64 e roda como um usuário não root. Veja [Docker](/docs/deployment/#docker) para o compose com todas as opções.',
    },
    helm: {
      install: 'Instale o chart',
      reach: 'Acesse',
      note: 'A versão do chart acompanha a versão do aplicativo. Veja [Helm](/docs/deployment/#kubernetes-with-helm) para valores, ingress e secrets.',
    },
    nix: {
      run: 'Rode a partir do flake',
      openText: 'Os segredos são gerados e o banco de dados é criado na primeira inicialização.',
      note: 'Os dados vão para `~/.local/share/gitea-mirror`, a menos que você defina `DATA_DIR`. Um módulo NixOS está incluído; veja [Nix e NixOS](/docs/deployment/#nix-and-nixos).',
    },
    proxmox: {
      run: 'Rode isto no shell do Proxmox VE',
      note: 'O script cria e configura um contêiner LXC. Ele é mantido pelo projeto [Proxmox VE Community Scripts](https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror).',
    },
    source: {
      build: 'Clone e compile',
      secrets: 'Defina os dois segredos uma vez e depois inicie',
      note: 'Requer o [Bun](https://bun.sh). Veja [Bare metal com Bun](/docs/deployment/#bare-metal-with-bun) para rodar sob o systemd.',
    },
  },

  problems: {
    title: 'Por que as pessoas usam',
    all: 'Todos os guias',
    items: {
      access: {
        title: 'Caso você perca o acesso ao GitHub',
        body: 'Contas são bloqueadas, tokens vazam, organizações são excluídas. Uma cópia no seu próprio servidor guarda o código, as issues e as releases que, de outra forma, você perderia junto.',
        link: 'Guia de backup do GitHub',
      },
      depend: {
        title: 'Para manter os projetos dos quais você depende',
        body: 'Repositórios em que você se baseia são arquivados, removidos ou reescritos. Espelhe as organizações e os projetos com estrela dos quais você depende, e continue trabalhando se eles sumirem.',
        link: 'Guia de repositórios com estrela',
      },
      move: {
        title: 'Para migrar para o seu próprio Gitea',
        body: 'Espelhe tudo primeiro, mantenha sincronizado enquanto confere e faça a troca quando estiver pronto. Nada muda na origem.',
        link: 'Guia de migração',
      },
    },
  },

  faq: {
    title: 'Perguntas',
    lede: 'As respostas curtas. As [perguntas frequentes](/docs/faq/) têm o resto.',
    items: [
      {
        q: 'É gratuito?',
        a: 'Sim. O Gitea Mirror é de código aberto sob a AGPL-3.0 e não tem plano pago. Você o roda, assim como o servidor Gitea ou Forgejo para onde ele espelha, no seu próprio hardware.',
      },
      {
        q: 'Preciso já ter um servidor Gitea ou Forgejo?',
        a: 'Sim. O Gitea Mirror cria e gerencia espelhos em um servidor que você já mantém; ele não inclui um. Os dois podem rodar na mesma máquina.',
      },
      {
        q: 'Onde o código vai parar?',
        a: 'No Gitea ou Forgejo, como repositórios espelho que você pode navegar e clonar como qualquer outro. O próprio Gitea Mirror guarda suas configurações, o histórico de tarefas e eventuais snapshots de force push, além de clones bare para destinos push no GitHub ou GitLab.',
      },
      {
        q: 'Com que frequência ele sincroniza?',
        a: 'No agendamento que você definir, de uma vez por hora até uma vez por dia, ou em qualquer intervalo ou expressão cron via SCHEDULE_INTERVAL. O Gitea e o Forgejo também atualizam cada espelho no próprio intervalo, 8 horas por padrão.',
      },
      {
        q: 'Funciona com GitHub Enterprise ou um GitLab auto-hospedado?',
        a: 'Sim. Informe o endereço do servidor como a URL da instância da origem. O GitHub Enterprise Cloud com residência de dados precisa da variável de ambiente GH_API_URL.',
      },
      {
        q: 'Está pronto para uso empresarial?',
        a: 'É um projeto comunitário, sem contrato de suporte nem SLA. Serve bem para homelabs, desenvolvedores independentes e equipes pequenas que se sentem à vontade para manter os próprios serviços.',
      },
    ],
  },

  closing: {
    title: 'Rode ao lado do seu Gitea',
    body: 'Inicie o contêiner, adicione um token para a sua origem e outro para o seu destino, e escolha o que espelhar. Código aberto desde maio de 2025, 190+ releases, AGPL-3.0.',
    quickstart: 'Ler o início rápido',
    github: 'Ver no GitHub',
  },
};

export default ptBR;
