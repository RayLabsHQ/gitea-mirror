# Translations

The web interface is translated into Simplified Chinese (`zh-CN`), German (`de`), French (`fr`), Spanish (`es`), Russian (`ru`), Brazilian Portuguese (`pt-BR`) and Arabic (`ar`). English is the source.

Server logs, API error messages, the activity log, notification texts and release notes stay in English. People paste them into issues and search for them, and an English message finds answers that a translated one does not.

## How it works

- Messages live in `src/i18n/messages/<locale>.json`, one file per language, nested by area (`common`, `nav`, `config.github`, ...). They use ICU MessageFormat through [use-intl](https://next-intl.dev/docs/usage/translations).
- The reader's language comes from the `gm-locale` cookie, which the language menu in the header and the picker on the login screen set, then from the browser's `Accept-Language`, then English. There are no language prefixes in app URLs.
- Each Astro page calls `pageI18n(Astro)` (`src/i18n/page.ts`), which picks the locale, sets `<html lang>`, translates the `<title>` and hands the island the locale and its messages. English fills any message a translation lacks.
- Components read messages with `useTranslations("area")`. Keys are type-checked against `en.json`.
- Dates and numbers follow the interface language through `formatLocale()` (`src/i18n/format-locale.ts`); `formatDateTime`, `formatLastSyncTime` and friends already use it.

## Adding or changing text

1. Add the English message to `en.json` under the component's area, and use it with `t("key")`.
2. Add the same key to every other locale file. If you can't translate, say so in the pull request and a maintainer will fill it in before merging.
3. Run `bun test src/i18n`. It fails when a locale has missing or extra keys, a message doesn't parse, arguments or tags differ from English, a plural uses a form the language doesn't have, a `t()` call passes different arguments than its English message uses, or a component under `src/components` still has hardcoded interface text (`bun src/i18n/hardcoded-text.ts <file>` checks one file).

Text that reads the same in every language (a product name, an environment variable, a code sample) can stay in the component: put it in `<code>`, or add an `// i18n-ignore` comment on the line or the line above.

### Message format

- Arguments: `"Synced {name}"` with `t("synced", { name })`.
- Plurals: `"{count, plural, one {# repository} other {# repositories}}"`. Use `#` for the number. Russian needs `one`, `few`, `many` and `other`; Arabic needs `one`, `two`, `few`, `many` and `other`; Chinese needs only `other`.
- Choices: `"{kind, select, org {Organization} other {User}}"`.
- Markup: `"Read the <link>docs</link>"` with `t.rich("key", { link: (chunks) => <a href=...>{chunks}</a> })`. Tags must match English.
- A literal `{`, `}` or `<` must be quoted with apostrophes (`'{'`). An apostrophe right before a brace starts a quote, so write `’` (typographic) in French, or avoid `'{`.
- Never build a sentence from pieces (`t("mirrored") + " " + name`); word order differs between languages. Put the whole sentence in one message with arguments.

### Style

- Keep the English text as it was when converting a component; this is a translation, not a rewrite.
- Formality: German uses `du`, French `vous`, Spanish `tú`, Russian `вы`, Portuguese `você`. Arabic is Modern Standard Arabic, short and natural, with Western digits and Arabic punctuation (`،` `؛` `؟`); buttons and menu items are verbal nouns, and help texts use short imperatives or impersonal wording. Chinese uses `您` sparingly, as in leoz86's original catalog.
- Keep product and platform names as they are: Gitea Mirror, GitHub, GitLab, Gitea, Forgejo, Gitee, Codeberg, Docker, LFS, SSO, OIDC, API, MCP.
- Keep environment variables, paths, cron syntax and code untranslated.
- Short labels stay short: buttons, tabs and badges have little room.
- French puts a no-break space (U+00A0) before `:`, `?`, `!` and `;`.

## Right to left

Arabic turns the whole page around. `isRtl` in `src/i18n/config.ts` says which languages do, and the pages set `dir` from it.

- Use the start and end classes (`ms-2`, `pe-3`, `start-0`, `text-end`) instead of left and right ones, so a component works both ways.
- Arrows that point along the line get `rtl:rotate-180`.
- `translate-x-*` stays physical: give it an `rtl:` twin.
- A line that mixes numbers and English names with translated text can come out in the wrong order. Put such parts through `isolate()` from `src/i18n/format-locale.ts`.
- Code, URLs and log lines stay left to right.

## Glossary

Use these terms everywhere so the same thing has the same name on every screen.

| English | zh-CN | de | fr | es | ru | pt-BR | ar |
| --- | --- | --- | --- | --- | --- | --- | --- |
| mirror (noun) | 镜像 | Mirror | miroir | réplica | зеркало | espelho | نسخة متطابقة، نسخ متطابقة |
| mirror (verb) | 镜像 | spiegeln | mettre en miroir | replicar | зеркалировать | espelhar | نسخ متطابق، نسخ |
| repository | 仓库 | Repository (Pl. Repositories) | dépôt | repositorio | репозиторий | repositório | مستودع، مستودعات |
| organization | 组织 | Organisation | organisation | organización | организация | organização | مؤسسة، مؤسسات |
| source | 源平台 | Quelle | source | origen | источник | origem | المصدر |
| destination | 目标平台 | Ziel | destination | destino | назначение | destino | الوجهة |
| sync | 同步 | synchronisieren, Synchronisierung | synchroniser, synchronisation | sincronizar, sincronización | синхронизировать, синхронизация | sincronizar, sincronização | مزامنة، تمت المزامنة، تجري المزامنة |
| import | 导入 | importieren | importer | importar | импортировать | importar | استيراد |
| token, access token | 令牌, 访问令牌 | Token, Zugriffstoken | jeton, jeton d’accès | token, token de acceso | токен, токен доступа | token, token de acesso | رمز، رمز الوصول |
| issue | Issue | Issue | ticket | incidencia | задача | issue | مشكلة، مشكلات |
| pull request | Pull Request | Pull Request | pull request | pull request | запрос на слияние | pull request | طلب سحب، طلبات السحب |
| release | Release | Release | publication | lanzamiento | релиз | release | إصدار |
| release asset | Release 附件 | Release-Asset | fichier de publication | archivo del lanzamiento | файл релиза | arquivo da release | ملف الإصدار |
| label | 标签 | Label | label | etiqueta | метка | etiqueta | وسم، وسوم |
| milestone | 里程碑 | Meilenstein | jalon | hito | этап | marco | مرحلة رئيسية |
| tag (git) | 标签 (Git 标签) | Tag | tag | tag | тег | tag | علامة (Git)، علامات |
| branch | 分支 | Branch | branche | rama | ветка | branch | فرع، فروع |
| wiki | Wiki | Wiki | wiki | wiki | вики | wiki | ويكي |
| fork | Fork | Fork | fork | fork | форк | fork | نسخة متفرعة، نسخ متفرعة |
| starred | 已加星 | mit Stern | étoilé | con estrella | отмеченные звездой | com estrela | مميّز بنجمة |
| archived | 已归档 | archiviert | archivé | archivado | в архиве | arquivado | مؤرشف |
| metadata | 元数据 | Metadaten | métadonnées | metadatos | метаданные | metadados | البيانات الوصفية |
| owner | 所属者 | Besitzer | propriétaire | propietario | владелец | proprietário | المالك |
| schedule | 定时计划 | Zeitplan | planification | programación | расписание | agendamento | الجدولة |
| interval | 间隔 | Intervall | intervalle | intervalo | интервал | intervalo | الفاصل الزمني |
| cleanup | 清理 | Bereinigung | nettoyage | limpieza | очистка | limpeza | التنظيف |
| notification | 通知 | Benachrichtigung | notification | notificación | уведомление | notificação | إشعار، إشعارات |
| activity log | 活动日志 | Aktivitätsprotokoll | journal d’activité | registro de actividad | журнал активности | registro de atividades | سجل النشاط |
| push mirror | 推送镜像 | Push-Mirror | miroir push | réplica push | push-зеркало | espelho push | نسخة متطابقة بالدفع |
| force-push protection | 强制推送保护 | Force-Push-Schutz | protection contre les force-push | protección contra force push | защита от force push | proteção contra force push | الحماية من الدفع القسري |
| rate limit | 速率限制 | Ratenlimit | limite de débit | límite de solicitudes | лимит запросов | limite de requisições | حد الطلبات |
| API key | API 密钥 | API-Schlüssel | clé d’API | clave de API | API-ключ | chave de API | مفتاح API |
| SSO provider | SSO 提供方 | SSO-Anbieter | fournisseur SSO | proveedor SSO | SSO-провайдер | provedor SSO | موفّر SSO |
| container image | 容器镜像 | Container-Image | image de conteneur | imagen de contenedor | образ контейнера | imagem de contêiner | صورة حاوية |
| dashboard | 仪表盘 | Dashboard | tableau de bord | panel | панель | painel | لوحة المعلومات |
| settings, configuration | 配置 | Konfiguration, Einstellungen | configuration, paramètres | configuración, ajustes | настройки | configuração | الإعدادات، التهيئة |

## Credits

The first Chinese catalog came from leoz86 in #710.
