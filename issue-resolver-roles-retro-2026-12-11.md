# Ретроспектива ролей issue-resolver

Дата: 2026-12-11. Источники: `backend/data/issue-resolver.db` (57 итераций, 333 запуска шагов), 552 сессии в `~/.pi/agent/sessions/issue-*`, `prompts/`, `backend/src/pi/tool-policy.ts`, `backend/src/workflow/prompts/skill-routing.ts`.

## Вердикт

Роли спроектированы хорошо: оси разделены, severity-лестница единая, read-only enforced в коде. Проблема не в устройстве ролей, а в том, что **скиллы до большинства ролей не доходят фактически** — они объявлены, но не вызваны. И один класс дефектов съедает почти половину блокирующих находок, при этом ни одна роль не обязана его проверять.

| Роль | Сессий | Вызовов `skill()` | Что это значит |
| ---- | ------ | ----------------- | -------------- |
| refine | 91 | 67 (53 сессии, 58%) | Единственная роль с обязательным вызовом в теле промпта — работает |
| resolve (single) | 121 | 27 (20 сессий, 17%) | Скиллы объявлены, но вызов не обязателен |
| resolve (stage-worker) | 97 | 30 (30 сессий, 31%) | То же, чуть лучше |
| test | 68 | 19 (18 сессий, 26%) | `agent-browser` вызывается, остальные почти нет |
| report | 18 | 6 (5 сессий, 28%) | `artifact-style`/`glyph` — через раз |
| devops | 15 | 5 (5 сессий, 33%) | `container-environment` — через раз |
| review | 87 | **0** | `clean-code` не вызван ни разу за 87 сессий |
| pr | 55 | 0 | По thiếtению: скилл `pr` вставлен в промпт verbatim |

Механизм виден невооружённым глазом: `refine` — единственная роль, где тело промпта содержит именной обязательный вызов (`step-refine.md:97`: «call `skill("refine")` before the first question»), и единственная с adoption выше 50%. Все остальные получают только общий блок `## Skills you have, and when to call them` (`skill-routing.ts:26`) — и он проигрывает конкуренцию за внимание с 30 000 символов остального промпта.

## Ретро

Кандидаты по убыванию важности.

### Скиллы: `web-design-guidelines` установлен, но не назначен ни одной роли

Скилл лежит в контейнере (`~/.agents/skills/web-design-guidelines`, 969 383 установки, источник `vercel-labs/agent-skills`) и отсутствует в `STEP_SKILLS` для всех семи шагов. При этом его правила буквально совпадают с блокирующими находками, которые роли находят заново в каждой итерации:

| Находка (major) | Правило в `references/command.md` |
| --------------- | --------------------------------- |
| «sticky section navigation hides the section heading on every anchor jump at <=640 px» (2026-11-03, test) | `:25` — `scroll-margin-top` on heading anchors |
| «the first card now skips a heading level: h1 -> h3 'Options' on all 37 routes» (2026-11-27, review) | `:24` — Headings hierarchical `<h1>`–`<h6>` |
| «Disabled text inputs keep their enabled appearance» (2026-11-03, test) | `:140` — Interactive states increase contrast |
| «a disabled primary list row paints the hover fill» (2026-11-27, review) | `:140` — то же правило |
| «styles README contradicts its own file and AGENTS.md on focus-ring suppression» (2026-12-09, review) | `:31-33` — visible focus, `:focus-visible` over `:focus` |

Первая находка стоила двух циклов разработки (test a3 и test a4, 2026-11-03). Правило, которое её предотвращает, уже лежит на диске — 191 строка, без сети, снапшот запинен по SHA-256.

Предлагаемое изменение: добавить `web-design-guidelines` в `STEP_SKILLS` для `resolve` и `test`, строку-триггер в `SKILL_TRIGGERS`. Для `review` — не добавлять: его ось «standards» судит по правилам репозитория, а не по внешнему гайдлайну, и `review-standards.md` прямо говорит, что задокументированное правило репозитория побеждает вкус скилла.

### Промпты: 12 из 27 блокирующих находок — расхождение документации и кода

Из 844 находок в review/test 491 упоминают документацию; из 27 блокирующих — 12. На 2026-12-09 в одном раунде review 8 из 11 блокирующих находок были прозой, а не кодом:

- «kc_front_libs migration guide documents a field contract the DS components publish»
- «Migration guide justifies kc-password-input with a false claim about the legacy field»
- «Migration guide names stylesheet families that do not exist»
- «The API reference publishes a class name as a selector»
- «styles README contradicts its own file and AGENTS.md on focus-ring suppression»
- «kc_front_icons documents two opposite rules about the Node floor»
- «New libs AGENTS.md host-box invariant points at the wrong component»
- «KOSD-MANUAL-CHECKLIST.md identifies a different build than the one shipped, on every provenance field»

Правило уже есть — `workspace/AGENTS.md`: «Keep docs in sync with functionality… treat a stale doc as a bug». Но оно не операционализировано: в `prompts/` нет ни одного упоминания синхронизации документации (grep по `docs in sync|stale doc|keep docs` — ноль), а `step-resolve-single.md` в HARD-RULES перечисляет typecheck, lint, тесты и нарратив, но не документы. Роль `resolve` узнаёт о требовании только если прочитает `AGENTS.md` репозитория по своей инициативе.

Цена: целый цикл разработки на переписывание прозы. Это самый дорогой из найденных классов.

### Скиллы: `clean-code` в review — мёртвый груз

`STEP_SKILLS[review] = ['clean-code', ...LENS_SKILLS]`. За 87 сессий — ноль вызовов. При этом:

- `review-standards.md` уже несёт список из 12 smell'ов и потолок severity («Grade a smell at most `minor`»);
- тот же файл прямо ограничивает скилл: «This file also outranks any skill you have loaded: a skill's taste never raises a finding above the ceiling set here»;
- `clean-code` §3 «Good Comments: … TODOs» противоречит `CODING_STANDARDS.md` §Knowledge (комментариев нет) — конфликт уже разрешён приоритетом в `workspace/AGENTS.md`, но скилл всё равно занимает место в системном промпте.

Предлагаемое изменение: убрать `clean-code` из `review`. Ось standards судит по правилам репозитория, и внешний вкус ей не нужен — нужен список правил, который уже в промпте. Освободившееся место в списке скиллов — под `web-design-guidelines` в `resolve`/`test`.

### Промпты: общий блок роутинга не работает без именного вызова

Сравнение adoption (таблица выше) показывает: общий блок «Skills you have» даёт 0–33%, именной обязательный вызов в теле — 58%. Разница не в качестве скиллов и не в триггерах: `refine` и `resolve` получают один и тот же `skillRouting()`, но `step-refine.md:97` называет вызов явно и привязывает его к моменту («before the first question»).

Предлагаемое изменение: в телах `step-resolve-single.md`, `resolve-stages-worker.md`, `step-test.md` добавить по одному именному вызову, привязанному к моменту, по образцу refine. Не «вот список скиллов», а «перед первой правкой вызови `skill("clean-code")`», «перед первым сценарием вызови `skill("web-design-guidelines")`». Это дешевле, чем расширять список: у `resolve` уже 9 скиллов, и девятый не читается лучше первого.

### Промпты: `report` — самая падающая роль, 12 из 57

`report` падает чаще всех: 12/57 (21%) против review 18/62 (29%, но там падения — это найденные дефекты, то есть работающая роль) и resolve 4/72 (6%). Из 12 падений report 4 — «шаг завершился, не записав `.issue-step-result.json`», 8 — вообще без строки в `step_outputs`.

Промпт `step-report.md` — 451 строка, медианный доставленный промпт 30 851 символ, и контракт требует четыре артефакта: `report.md`, `report.json`, `.issue-step-result.json`, плюс self-check перед записью. Роль, которая должна собрать всё, что сделали остальные, получает самый длинный контракт и не имеет обязательного вызова скилла (`artifact-style` вызван в 5 сессиях из 18).

Предлагаемое изменение: не расширять промпт. Вынести схему `report.json` и closed sets в отдельный файл, который роль читает по необходимости, а не держит в промпте; оставить в промпте порядок записи артефактов и обязательный вызов `skill("artifact-style")` перед формированием Answer.

### Скиллы: для doc-drift нет внешнего скилла приемлемого качества

Поиск по экосистеме (`skills.sh/api/search`, запросы `documentation`, `docs drift stale sync`) даёт для класса «документация расходится с кодом» только:

| Скилл | Установок |
| ----- | --------- |
| `github/awesome-copilot/docs-sync-audit` | 123 |
| `haydenbleasel/blume/blume-update-docs` | 468 |
| `yebali/yebali-coding-skills/sync-docs` | 21 |
| `acedergren/agentic-tools/doc-sync` | 21 |

Порог качества из `find-skills` — 1K+ установок, осторожно ниже 100. Ни один не проходит. Топовые «documentation»-скиллы (`addyosmani/agent-skills/documentation-and-adrs`, 91 369) — про то, как писать документацию, а не про то, как проверить, что она не врёт о коде. Это другая задача.

Предлагаемое изменение: написать свой скилл в `agent-skills/` методом `writing-for-agents` (он установлен и уже используется в retro). Содержание — не «пиши хорошую документацию», а проверка: для каждого изменённого публичного имени, селектора, пути, дефолта и версии найти документы, которые его называют, и сверить с кодом; расхождение — находка. Роль `resolve` вызывает его перед сдачей, роль `review` — на оси standards. Скилл ложится ровно на правило, которое в `AGENTS.md` уже есть, и делает его проверяемым.

### Промпты: `pr` правит описание вместо того, чтобы написать его один раз

`step-pr.md`: «That file IS the deliverable: write it once, and do not draft the text in a scratch file first». В 55 сессиях — 79 `write` и 18 `edit`, причём `edit` идёт по `mr-description.md` (например, `iterations/7/mr-description.md`, две правки подряд). Роль переписывает deliverable вместо того, чтобы собрать его из hand-off.

Мелочь по сравнению с остальным, но это тот же корень: контракт «напиши один раз» не подкреплён порядком действий. `## Process` требует прочитать hand-off, собрать change set, затем писать — а роль начинает писать до того, как собрала факты.

## Стоит внимания

**Убрать `clean-code` из `review` — решение человека.** Формально это ослабление роли: скилл объявлен, но не вызывается, и удаление меняет только системный промпт. Однако `0a7fc4d0 feat: review skills and read-only` добавлял его намеренно, и решение «роли не нужен внешний вкус» стоит подтвердить, а не выводить из нуля вызовов. Ноль вызовов может означать и «скилл не нужен», и «роль не доходит до него» — данные не различают эти два объяснения.

**Свой скилл для doc-drift — это новый артефакт в репозитории, а не правка промпта.** Он потребует места в `STEP_SKILLS`, строки в `SKILL_TRIGGERS`, записи в Dockerfile-списке (по `workspace/AGENTS.md`: скилл, добавленный в Dockerfile, требует ребилда, launch-overlay его не подхватит) и синхронизации `container-environment`. Цена входа выше, чем у остальных кандидатов; выгода — 12 блокирующих находок из 27.

**Что проверено и оказалось НЕ дефектом.** Забаненные `memory_*` действительно не доходят до шагов: 860 вызовов до коммита `5bc2329d` (2026-12-09 20:47) и ноль после — на 33 сессиях всех шести ролей. `room_*` — ноль вызовов за все 552 сессии. Severity-лестница работает: 12 вердиктов `fail` без единой `major`/`critical` находки не отправили изменение на доработку (`shared/src/workflow.ts:92`, `blockingFindings`), как и обещает `severity.md`. Read-only в `review` соблюдён: 96 записей в `.review.md`, 26 в `.issue-step-result.json`, ни одной в исходники.
