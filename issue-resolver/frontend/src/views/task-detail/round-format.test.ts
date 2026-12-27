import { describe, expect, it } from "vitest";
import { parseRound, roundAnswerValue } from "./round-format";

const ROUND = `❓ **Q1** - **Scope**: one screen or three?

➡️ One screen first.

❓ **Q2** - **Priority**: ship now or later?

➡️ Ship now.`;

describe("parseRound", () => {
  it("splits a grilling round into questions with recommendations", () => {
    const qs = parseRound(ROUND);
    expect(qs).toHaveLength(2);
    expect(qs?.[0]).toEqual({
      id: "Q1",
      text: "Scope: one screen or three?",
      recommendation: "One screen first.",
    });
    expect(qs?.[1]?.id).toBe("Q2");
    expect(qs?.[1]?.recommendation).toBe("Ship now.");
  });

  it("returns null for text that is not a round", () => {
    expect(parseRound("just some text")).toBeNull();
    expect(parseRound("")).toBeNull();
  });

  it("tolerates missing bold and a missing recommendation", () => {
    const qs = parseRound("❓ Q1 - hello\n❓ Q2 - world\n➡️ yes");
    expect(qs?.[0]).toEqual({ id: "Q1", text: "hello", recommendation: "" });
    expect(qs?.[1]?.recommendation).toBe("yes");
  });

  it("keeps a multi-paragraph question body together", () => {
    const qs = parseRound("❓ **Q1** - **A**: para one\n\npara two\n\n➡️ rec");
    expect(qs?.[0]?.text).toBe("A: para one\n\npara two");
    expect(qs?.[0]?.recommendation).toBe("rec");
  });
});

describe("roundAnswerValue", () => {
  it("keys answers by question id", () => {
    const qs = parseRound(ROUND);
    expect(roundAnswerValue(qs ?? [], ["three", "later"])).toBe(
      "Q1: three\n\nQ2: later",
    );
  });

  it("trims answers and tolerates missing ones", () => {
    const qs = parseRound(ROUND);
    expect(roundAnswerValue(qs ?? [], ["  x  "])).toBe("Q1: x\n\nQ2: ");
  });
});

const NUMBERED_ROUND = "Факты, которые я уже измерил (не вопросы):\n- Аккаунт `robot` работает локально: POST через прокси `/identity/` → HTTP 200, `kvadraid_ok_auth_successful_v2`, session_tokens, **без второго фактора**. Значит авторизованную зону можно увидеть по-настоящему.\n- В Figma есть нужные варианты: `[Local-Orginizer] Header` → `Property 1=login` (127:33942) и `logout` (127:33941, уже сделан в итерации 52); `Main screen` → `login, theme=light` (127:33765) / `theme=dark` (235:78030); блок иконок `[Local-Orginizer] Apps` (170:18215 Desktop-Tablet, 170:18216 Mobile) и `[Local-Orginizer] App icon` (153:47271/47273/47278, 124×136).\n- AGENTS.md remote прямо говорит: post-auth хэдер сейчас «legacy white bar and all slots — restyling it belongs to the post-auth design». Это и есть эта итерация.\n- API воркспейса (`/workspaces/api/v1/branding`, `/users/me`, `/support/admins`) локально НЕ проксируется: отдаётся index.html шелла (200 text/html). Напрямую стенд отвечает 200 JSON. Отсюда «Администратор пока не назначен» и пустой user-info в авторизованной зоне.\n- 2FA в kc_front: второй шаг `KcSecondFactorFormComponent` во flow `log_in`, ветка `confirmRequest` в `onSubmitSuccess`, phone-ветка `submitInit`, `provideSecondFactorConfig` в app.config, зависимость `@kc/second-factor`, спеки и доки.\n\n---\n\n**1. Насколько глубоко вычищаем 2FA?**\n➡️ Рекомендую: удаляем шаг целиком — flow `log_in` становится одной карточкой логина; убираем ветку подтверждения в `onSubmitSuccess`, phone-ветку `submitInit`, `provideSecondFactorConfig`, зависимость `@kc/second-factor` (+lockfile), моки в спеках и упоминания в README/RUN_INSTRUCTIONS/AGENTS. Типы, которые станут мёртвыми (`ConfirmableResponse`, если больше не используется), тоже убираем. **Записи enum `kvadraid_*_2fa_flag` в `types/responses.ts` оставляем** — это словарь msg_code сервера для чужой фичи (смена флага 2FA в профиле), а не шаг авторизации.\nАльтернативы: (b) вычистить вообще всё с именем 2fa, включая enum; (c) пакет оставить, шаг только отключить.\n\n**2. Что показывать, если сервер всё же требует подтверждения (200 с `request_ids`, аккаунт с включённой 2FA)?**\n➡️ Рекомендую: не переходить на пустой шаг и не зависать — показать на карточке логина сообщение сервера, а если его нет — штатную общую ошибку; спиннер снимается. (Молчаливое игнорирование = вечный лоадер; возвращать код-форму = противоречит удалению.)\n\n**3. Хэдер в авторизованной зоне: строгое 1:1 с Figma или сохраняем существующие слоты?**\nСейчас в post-auth хэдере есть: кнопка сайдбара, дропдаун всех сервисов, admin-кнопка, поддержка («?»), уведомления (скрыты в intro-layout), user-info/дропдаун выхода. Вариант Figma `Property 1=login` показывает лого + кнопку сервисов/профиля + одну icon-button.\n➡️ Рекомендую: **визуально 1:1 по дизайну** (токены DS 2.0, размеры, типографика, монограмма), но **существующие рабочие слоты не удаляем** — admin/поддержка/уведомления/выход остаются, уведомления включаем, если дизайн их показывает. Хэдер становится theme-aware (light/dark по системной теме, как волна на логине), жёсткий `theme=\"light\"` в intro-layout убираем.\nАльтернатива: (b) строго по дизайну — скрыть всё, чего в варианте нет (потеряем часть работающих функций).\n\n**4. Home-экран: состав.**\n➡️ Рекомендую: заголовок «Добро пожаловать» + сетка иконок приложений по Figma (`Apps` / `App icon`, плитка 124×136, подпись под иконкой), адаптив desktop/tablet/mobile. **Виджеты не делаем вообще** (ни заглушек, ни каркаса). Источник данных оставляем текущий (статический список сервисов × feature-flags), кнопку «Служба поддержки» не трогаем. Фон/отступы страницы — по дизайну main screen.\nАльтернатива: (b) только перекрасить существующую сетку 64×64 без изменения геометрии плитки.\n\n**5. Артворк иконок приложений.**\n➡️ Рекомендую: выгрузить иконки приложений из Figma (get_screenshot по нодам работает; get_design_context на этом файле висит — не использовать) и положить как assets remote, чтобы плитки совпали с дизайном. Если нода не экспортируется (квота/растр) — оставляем текущий SVG и честно фиксируем расхождение в отчёте, а не рисуем «похожую» иконку.\nАльтернативы: (b) оставить текущие legacy SVG, менять только layout/токены; (c) взять глифы из `@kc/icons`.\n\n**6. Реальные данные в авторизованной зоне: расширяем dev-прокси?**\n➡️ Рекомендую: да — добавить в `proxy.conf.mjs` same-origin прокси для API воркспейса (`/workspaces/`) и уведомлений (`/kb/notifications/`), а gitignored `vars.json` перевести на собственный origin шелла (`commonApiHost` → localhost:5275). Тогда с аккаунтом robot хэдер покажет настоящие branding/user-info/support, а не заглушки. Прецедент: итерации 53–54 («делай через проксю»), prod-конфиги не трогаем.\nАльтернатива: (b) не расширять, проверять на перехваченных моках (реальные данные не увидим).\n\n**7. Границы репозиториев (подтверждение).**\n➡️ Рекомендую: меняем только `kc_front` и `kc_remote_components` (у них create MR: yes). `kc_front_libs`, `kc_front_styles`, `kc_front_icons` — read-only; если нужного DS-примитива нет, делаем локально в remote (прецедент итерации 52), а не правим пакет. Пароль robot в файлы репозиториев и в MR не пишем — только в рабочие артефакты задачи.\n";

describe("parseRound — numbered bold headings", () => {
  it("splits the real iteration-56 round into one field per question", () => {
    const qs = parseRound(NUMBERED_ROUND);
    expect(qs).toHaveLength(7);
    expect(qs?.[0]?.id).toBe("Q1");
    expect(qs?.[0]?.text).toContain("Насколько глубоко вычищаем 2FA?");
    expect(qs?.[0]?.text).not.toContain("Факты, которые я уже измерил");
    expect(qs?.[0]?.recommendation).toMatch(/^Рекомендую: удаляем шаг целиком/);
    expect(qs?.[2]?.text).toContain("Сейчас в post-auth хэдере есть");
    expect(qs?.[6]?.id).toBe("Q7");
    expect(qs?.[6]?.recommendation).toMatch(/^Рекомендую: меняем только/);
  });

  it("accepts a minimal numbered round without a preamble", () => {
    const qs = parseRound(
      "**1. Scope?**\n➡️ One screen.\n\n**2) Priority?**\n➡️ Now.",
    );
    expect(qs).toHaveLength(2);
    expect(qs?.[0]).toEqual({
      id: "Q1",
      text: "Scope?",
      recommendation: "One screen.",
    });
    expect(qs?.[1]).toEqual({ id: "Q2", text: "Priority?", recommendation: "Now." });
  });

  it("still returns null for text that is not a round", () => {
    expect(parseRound("1. plain numbered list\n2. without bold")).toBeNull();
  });
});
