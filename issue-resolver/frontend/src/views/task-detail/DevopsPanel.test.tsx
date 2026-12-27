import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import {
  formatDateTime,
  RunState,
  StepRunStatus,
  SyntheticDevopsContext,
  type StepRunWithLog,
} from "@issue-resolver/shared";
import type { DevopsStatus } from "../../api/client";
import DevopsPanel from "./DevopsPanel";

const AT = "2026-12-04T07:04:31.000Z";

function statusInfo(overrides: Partial<DevopsStatus> = {}): DevopsStatus {
  return { status: RunState.idle, ...overrides };
}

function noticeOf(
  context: SyntheticDevopsContext,
  feedback = "git clone --bare … timed out after 300000ms",
  status: StepRunStatus = StepRunStatus.failed,
) {
  return { context, feedback, at: AT, status };
}

function makeRunLog(overrides: Partial<StepRunWithLog> = {}): StepRunWithLog {
  return {
    id: "run-1",
    issue_id: "issue-1",
    iteration_id: null,
    step: "devops",
    attempt: 1,
    context: "manual",
    status: StepRunStatus.failed,
    feedback: "app: нет package.json",
    created_at: "2026-12-04T07:00:00.000Z",
    updated_at: "2026-12-04T07:01:00.000Z",
    stdout: "",
    stderr: "",
    sessionId: null,
    stats: null,
    report: null,
    screenshotsDir: null,
    ...overrides,
  } as StepRunWithLog;
}

function renderPanel(
  status: DevopsStatus | null,
  runLog: StepRunWithLog | null = null,
) {
  render(
    <DevopsPanel
      phase={status?.status ?? RunState.idle}
      statusInfo={status}
      runLog={runLog}
      events={[]}
      starting={false}
      error={null}
      actions={{ onRefresh: vi.fn(), onOpenOutput: vi.fn() }}
    />,
  );
}

afterEach(cleanup);

describe("DevopsPanel — синтетический маркер", () => {
  it("без маркера предупреждения нет", () => {
    renderPanel(statusInfo());

    expect(screen.getByTestId("devops-idle")).toBeInTheDocument();
    expect(screen.queryByTestId("devops-notice")).toBeNull();
  });

  it("маркер правки репозиториев — предупреждение: своя фраза, затем feedback дословно, и время", () => {
    renderPanel(statusInfo({ notice: noticeOf(SyntheticDevopsContext.repos_edited) }));

    const notice = screen.getByTestId("devops-notice");
    expect(notice.textContent).toMatch(
      /Не удалось применить правку репозиториев: git clone --bare … timed out after 300000ms/,
    );
    expect(notice).toHaveTextContent(formatDateTime(AT));
    expect(screen.getByTestId("devops-notice-time")).toHaveAttribute(
      "title",
      AT,
    );
  });

  it("маркер отказа dev-сервера называется своим словом", () => {
    renderPanel(
      statusInfo({
        notice: noticeOf(
          SyntheticDevopsContext.dev_server_restart,
          "Нет свободных dev-портов в окне процесса 5175–5199",
        ),
      }),
    );

    expect(screen.getByTestId("devops-notice")).toHaveTextContent(
      "Не удалось перезапустить dev-сервер",
    );
    expect(screen.getByTestId("devops-notice")).toHaveTextContent(
      "Нет свободных dev-портов",
    );
  });

  it("маркер пропуска читается как пропуск, а не как отказ", () => {
    renderPanel(
      statusInfo({
        notice: noticeOf(
          SyntheticDevopsContext.repos_edited,
          "DevOps отложен: идёт ручной прогон",
          StepRunStatus.skipped,
        ),
      }),
    );

    const notice = screen.getByTestId("devops-notice");
    expect(notice.textContent).toMatch(
      /^⏭️ DevOps пропущен: DevOps отложен: идёт ручной прогон/,
    );
    expect(notice.textContent).not.toContain("Не удалось применить");
    expect(notice.textContent).not.toContain("⚠");
    expect(notice.className).toContain("#8A8A8A");
    expect(notice.className).not.toContain("#FFB000");
    expect(screen.getByTestId("devops-notice-time")).toHaveAttribute(
      "title",
      AT,
    );
  });

  it("оба контекста пропуска называются одинаково", () => {
    renderPanel(
      statusInfo({
        notice: noticeOf(
          SyntheticDevopsContext.dev_server_restart,
          "Нет свободных dev-портов в окне процесса 5175–5199",
          StepRunStatus.skipped,
        ),
      }),
    );

    const notice = screen.getByTestId("devops-notice");
    expect(notice).toHaveTextContent("DevOps пропущен");
    expect(notice.textContent).not.toContain("Не удалось перезапустить");
  });

  it("маркер отказа остаётся отказом без изменения фразы", () => {
    renderPanel(
      statusInfo({
        notice: noticeOf(SyntheticDevopsContext.repos_edited, "git clone упал"),
      }),
    );

    const notice = screen.getByTestId("devops-notice");
    expect(notice.textContent).toContain("⚠ Не удалось применить правку репозиториев: git clone упал");
    expect(notice.textContent).not.toMatch(/⏭/);
    expect(notice.className).toContain("#FFB000");
    expect(notice.className).not.toContain("#8A8A8A");
  });

  it("маркер не становится статусом прогона", () => {
    renderPanel(statusInfo({ notice: noticeOf(SyntheticDevopsContext.repos_edited) }));

    expect(screen.getByTestId("devops-idle")).toBeInTheDocument();
    expect(screen.queryByTestId("devops-failed")).toBeNull();
    expect(screen.queryByTestId("devops-success")).toBeNull();
    expect(screen.getByTestId("devops-restart")).toBeEnabled();
    expect(screen.queryByTestId("devops-expand")).toBeNull();
  });

  it("рядом с реальным прогоном причина прогона остаётся в статусе", () => {
    renderPanel(
      statusInfo({
        status: RunState.failed,
        runId: "run-1",
        feedback: "app: нет package.json",
        notice: noticeOf(SyntheticDevopsContext.repos_edited),
      }),
      makeRunLog(),
    );

    expect(screen.getByTestId("devops-failed")).toHaveTextContent(
      "нет package.json",
    );
    expect(screen.getByTestId("devops-notice")).toHaveTextContent("timed out");
    expect(screen.getByTestId("devops-expand")).toBeInTheDocument();
  });

  it("пропуск не становится статусом прогона", () => {
    renderPanel(
      statusInfo({
        notice: noticeOf(
          SyntheticDevopsContext.repos_edited,
          "DevOps отложен: идёт ручной прогон",
          StepRunStatus.skipped,
        ),
      }),
    );

    expect(screen.getByTestId("devops-idle")).toBeInTheDocument();
    expect(screen.queryByTestId("devops-failed")).toBeNull();
    expect(screen.queryByTestId("devops-success")).toBeNull();
    expect(screen.getByTestId("devops-restart")).toBeEnabled();
    expect(screen.queryByTestId("devops-expand")).toBeNull();
  });

  it("многострочная причина сохраняется дословно, без пересказа", () => {
    renderPanel(
      statusInfo({
        notice: noticeOf(
          SyntheticDevopsContext.repos_edited,
          "клонирование app:\nаутентификация не пройдена",
        ),
      }),
    );

    const notice = screen.getByTestId("devops-notice");
    expect(notice.textContent).toContain(
      "Не удалось применить правку репозиториев: клонирование app:\nаутентификация не пройдена",
    );
    expect(notice.querySelector("span")?.className).toContain(
      "whitespace-pre-wrap",
    );
  });
});
