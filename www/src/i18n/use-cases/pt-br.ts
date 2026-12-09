import type { UseCaseTranslations } from "./types";

const translations: UseCaseTranslations = {
  title: "Casos de uso do Gitea Mirror",
  description:
    "Guias passo a passo para fazer backup e migrar repositórios com o Gitea Mirror: origens GitHub, GitLab e Codeberg, Helm, Proxmox, Unraid e a API.",
  groups: {
    "Backing up": "Backup",
    "Other sources and destinations": "Outras origens e destinos",
    "Moving to your own server": "Migrando para o seu próprio servidor",
    "Installing and running": "Instalação e operação",
  },
  cases: {
    "backup-github-repositories": {
      title: "Backup de repositórios do GitHub",
      summary:
        "Espelhe continuamente os repositórios do GitHub em um Gitea auto-hospedado para que seus projetos pessoais fiquem seguros mesmo quando o GitHub tropeça.",
      painPoint:
        "Quem tem homelab depende da disponibilidade do GitHub, mas quer backups locais que preservem o histórico, os metadados e os arquivos LFS.",
      outcome:
        "As sincronizações automáticas capturam o histórico completo dos repositórios, os metadados e os arquivos, para você ter sempre uma cópia local atualizada.",
      tags: ["Redundância", "Sincronização contínua", "Homelab"],
    },
    "deploy-with-helm-chart": {
      title: "Instale com o Helm chart",
      summary:
        "Instale o projeto no Kubernetes com poucos comandos usando o Helm chart mantido pelo projeto e deixe seu espelho de backup rodando redondo.",
      painPoint:
        "Quem auto-hospeda quer backups do Git reproduzíveis sem escrever manifests à mão para cada cluster ou atualização.",
      outcome:
        "Values do Helm versionados guardam a configuração de backup, deixando reinstalações e atualizações rápidas, automatizáveis e de baixo risco.",
      tags: ["Kubernetes", "Helm", "Homelab"],
    },
    "proxmox-lxc-homelab": {
      title: "Suba no Proxmox LXC",
      summary:
        "Rode o script de uma linha do Proxmox VE para iniciar o gitea-mirror em um contêiner LXC ajustado para os backups do seu lab.",
      painPoint:
        "Quem tem homelab com Proxmox quer um backup do Git repetível sem montar contêineres, volumes e serviços à mão.",
      outcome:
        "O script da comunidade cria o contêiner, instala o Bun e configura a persistência, para o espelhamento funcionar minutos depois do boot.",
      tags: ["Proxmox", "Automação", "Homelab"],
    },
    "sync-github-to-self-hosted-gitea": {
      title: "Sincronize o GitHub com um Gitea auto-hospedado",
      summary:
        "Rode espelhos contínuos para que o Gitea do seu homelab ande junto com o GitHub, sem pulls manuais.",
      painPoint:
        "Quem gosta de mexer quer manter um Gitea local sincronizado, mas cron jobs com `git pull --mirror` quebram com metadados e repositórios novos.",
      outcome:
        "O Gitea Mirror descobre repositórios automaticamente, sincroniza metadados e respeita os intervalos, para a cópia da sua rede local bater com a origem a cada hora.",
      tags: ["Sincronização contínua", "Auto-hospedado", "Homelab"],
    },
    "preserve-github-history": {
      title: "Preserve o histórico do GitHub para sempre",
      summary:
        "Arquive o histórico de commits, as issues e as releases no Gitea para que projetos pessoais sobrevivam à remoção de contas ou à exclusão de repositórios.",
      painPoint:
        "Quem arquiva no homelab teme que mudanças em serviços SaaS apaguem anos de trabalho, mas as exportações manuais deixam de fora os metadados e os arquivos LFS.",
      outcome:
        "Espelhos agendados capturam o histórico completo com snapshots dos metadados, dando a você um arquivo isolado sob o seu controle.",
      tags: ["Arquivamento", "Metadados", "Homelab"],
    },
    "github-backup-automation": {
      title: "Automatize os backups do GitHub",
      summary:
        "Troque scripts frágeis por agendamentos baseados em políticas, verificações de saúde e alertas que mantêm seus backups do Git confiáveis.",
      painPoint:
        "Cron jobs e scripts de shell falham em silêncio e deixam você com espelhos desatualizados justo quando mais precisa restaurar.",
      outcome:
        "O Gitea Mirror acompanha o status das sincronizações, tenta de novo quando algo falha e expõe endpoints de saúde para você confiar em cada janela de backup.",
      tags: ["Automação", "Observabilidade", "Homelab"],
    },
    "starred-repos-collection": {
      title: "Monte uma coleção de repositórios com estrela",
      summary:
        "Espelhe os projetos do GitHub em que você deu estrela na sua própria biblioteca no Gitea para que os favoritos continuem navegáveis mesmo quando a origem desaparece.",
      painPoint:
        "Quem faz curadoria dá estrela em dezenas de repositórios, mas os perde quando os donos excluem ou renomeiam, e não existe uma cópia offline.",
      outcome:
        "O coletor de estrelas leva cada estrela para uma organização dedicada no Gitea, com os metadados intactos, para você mexer neles a longo prazo.",
      tags: ["Curadoria", "Automação", "Homelab"],
    },
    "vendor-lock-in-prevention": {
      title: "Esteja pronto para sair do GitHub",
      summary:
        "Mantenha um espelho sempre atualizado para poder trocar o GitHub por ferramentas auto-hospedadas sempre que as políticas mudarem.",
      painPoint:
        "Desenvolvedores independentes se preocupam com preços, mudanças de autenticação ou nos termos de uso, mas não têm uma alternativa viva para onde trocar na hora.",
      outcome:
        "Com espelhos contínuos, você pode apontar o DNS para o Gitea, continuar trabalhando localmente e avaliar alternativas sem tempo fora do ar.",
      tags: ["Independência de fornecedor", "Continuidade", "Homelab"],
    },
    "migrate-github-to-gitea": {
      title: "Migre do GitHub para o Gitea",
      summary:
        "Leve repositórios, issues, PRs, releases e wikis para um Gitea auto-hospedado rodando as duas plataformas em paralelo até a troca pegar.",
      painPoint:
        "Migrações de uma vez só copiam o código e perdem todo o resto, e as equipes voltam para o GitHub em poucas semanas.",
      outcome:
        "Um espelho sempre atualizado carrega o projeto inteiro e permite trocar o principal só quando as leituras e o CI já estão no Gitea.",
      tags: ["Migração", "Auto-hospedado", "Metadados"],
    },
    "mirror-git-lfs-repositories": {
      title: "Espelhe repositórios com Git LFS",
      summary:
        "Traga os objetos LFS junto com os espelhos e desative o LFS por repositório quando um armazenamento LFS quebrado bloquear a migração inteira.",
      painPoint:
        "Um repositório com objetos LFS ausentes faz falhar toda a migração dele no Gitea, e uma opção global de LFS obriga a uma escolha de tudo ou nada.",
      outcome:
        "As opções por repositório espelham o conteúdo LFS onde funciona e o pulam onde não funciona, para nenhum repositório ficar para trás.",
      tags: ["Git LFS", "Opções por repositório", "Solução de problemas"],
    },
    "github-api-rate-limits": {
      title: "Sobreviva aos limites de requisições da API do GitHub",
      summary:
        "Entenda o que a cota de 5.000 requisições por hora significa para o espelhamento e por que as requisições condicionais deixam as sincronizações frequentes quase de graça.",
      painPoint:
        "Sincronizações pesadas em metadados em centenas de repositórios podem esgotar a cota da API por hora e travar ferramentas de espelhamento ingênuas.",
      outcome:
        "As requisições condicionais com ETag transformam respostas sem mudança em 304 gratuitos, então o custo da sincronização acompanha o que mudou, e não a frequência com que você verifica.",
      tags: ["API do GitHub", "Desempenho", "Agendamento"],
    },
    "mirror-github-issues-pull-requests": {
      title: "Espelhe issues e pull requests",
      summary:
        "Leve as conversas das issues, as discussões de revisão, as releases e as wikis para o Gitea, convertidas de forma honesta onde as plataformas diferem.",
      painPoint:
        "Os clones preservam os commits, mas perdem o histórico de issues e PRs, onde está o conhecimento real do projeto.",
      outcome:
        "As issues chegam como issues nativas do Gitea, e os PRs viram registros com etiqueta e pesquisáveis, com os commits e o status de merge intactos.",
      tags: ["Metadados", "Issues", "Pull requests"],
    },
    "unraid-github-backup": {
      title: "Backup do GitHub no Unraid",
      summary:
        "Instale o template do Unraid, aponte-o para o contêiner do Gitea que você já roda e inclua os backups do GitHub na sua rotina de appdata.",
      painPoint:
        "Quem usa Unraid tem o hardware e o Gitea rodando, mas montar os backups do GitHub à mão significa scripts e cron jobs.",
      outcome:
        "O template só precisa de uma porta e de uma pasta de appdata, e o contêiner gera os próprios secrets, então backups agendados e com descoberta automática rodam no NAS que você já administra.",
      tags: ["Unraid", "Docker", "Homelab"],
    },
    "mirror-gitlab-to-gitea": {
      title: "Espelhe projetos do GitLab no Gitea",
      summary:
        "Aponte a origem para o gitlab.com ou para o seu próprio GitLab e mantenha projetos, grupos e subgrupos espelhados no Gitea em um agendamento.",
      painPoint:
        "Projetos que vivem no GitLab estavam fora do alcance de uma ferramenta que só falava com o GitHub, e pull mirrors feitos à mão não percebem projetos novos.",
      outcome:
        "Os projetos do GitLab são descobertos pela API, espelhados com branches, tags, wiki e LFS, e mantidos sincronizados como qualquer repositório do GitHub.",
      tags: ["GitLab", "Origens"],
    },
    "backup-codeberg-forgejo-repositories": {
      title: "Backup de repositórios do Codeberg e do Forgejo",
      summary:
        "Use uma instância do Gitea ou do Forgejo, Codeberg incluído, como origem, e o Forgejo como destino com nome próprio para a direção contrária.",
      painPoint:
        "Código no Codeberg ou em um segundo Gitea não tinha lugar em uma rotina de backup só do GitHub, e o Forgejo precisava fingir que era o Gitea.",
      outcome:
        "Qualquer host Gitea ou Forgejo pode ser a origem, o Forgejo é um destino por direito próprio, e cada linha lembra para onde foi espelhada.",
      tags: ["Codeberg", "Forgejo"],
    },
    "mirror-to-github-or-gitlab": {
      title: "Espelhe repositórios para o GitHub ou o GitLab",
      summary:
        "Faça do GitHub ou do GitLab o destino (beta): o push engine mantém um clone bare e faz push de branches e tags com force e prune a cada sincronização.",
      painPoint:
        "O GitHub não tem API de pull mirror e o GitLab guarda a dele para um plano pago, então ter uma cópia em um serviço hospedado significava scripts e cron.",
      outcome:
        "Os repositórios são criados no destino, sobrescritos para ficar iguais à origem a cada sincronização, e arquivados ou excluídos pela limpeza por meio da API do host.",
      tags: ["Push engine", "GitHub", "GitLab"],
    },
    "automate-mirrors-with-the-api": {
      title: "Automatize os espelhos com a API",
      summary:
        "Crie uma chave de API, adicione um repositório e inicie um espelho a partir de um script ou de um job de CI, e consulte o status sem abrir o painel.",
      painPoint:
        "Os repositórios novos esperavam a próxima importação agendada, e os pipelines não tinham como pedir ao espelho que se atualizasse.",
      outcome:
        "Uma chave no cabeçalho x-api-key aciona todos os endpoints que a interface usa, com validade e revogação na página de configuração.",
      tags: ["API", "CI/CD", "Automação"],
    },
    "adopt-existing-gitea-mirrors": {
      title: "Adote espelhos existentes do Gitea",
      summary:
        "A reconciliação compara o Gitea com o banco de dados, adota espelhos feitos à mão ou por uma ferramenta antiga e redefine as linhas cujo espelho sumiu.",
      painPoint:
        "Um espelho sem linha no banco de dados é invisível para a sincronização e para a limpeza, e um banco restaurado lista repositórios que já estão lá.",
      outcome:
        "Uma simulação divide o destino em quatro grupos, e as duas correções opcionais realinham as linhas e os espelhos sem excluir nada.",
      tags: ["Reconciliação", "Recuperação", "Manutenção"],
    },
    "control-release-asset-storage": {
      title: "Controle o armazenamento dos arquivos das releases",
      summary:
        "Mantenha as notas de todas as releases espelhadas, mas envie os binários só das mais recentes, no nível global ou por organização e repositório.",
      painPoint:
        "Um projeto que publica builds para cinco plataformas a cada quinzena transforma um espelho de releases em gigabytes de instaladores que ninguém vai rodar.",
      outcome:
        "Dois limites independentes decidem quantas releases existem no Gitea e quantas delas trazem arquivos, e uma opção que você ativa se quiser também exclui os anexos das mais antigas.",
      tags: ["Releases", "Armazenamento", "Opções por repositório"],
    },
  },
  text: {
    Guides: "Guias",
    "Walkthroughs for the jobs people use Gitea Mirror for. Each one says what to set up and what to expect, including the limits. For every setting, see the documentation.":
      "Roteiros para as tarefas em que as pessoas usam o Gitea Mirror. Cada um diz o que configurar e o que esperar, incluindo os limites. Para cada configuração, veja a [documentação](/docs/).",
    "Missing a guide for your setup? Ask in the discussions or open a pull request.":
      "Falta um guia para a sua configuração? [Pergunte nas discussões](https://github.com/RayLabsHQ/gitea-mirror/discussions) ou abra um pull request.",
  },
};

export default translations;
