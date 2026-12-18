import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TaskStatus, type Iteration } from "@issue-resolver/shared";
import IterationCard from "./IterationCard";
import { AsyncStateStatus } from "../../lib/async-state";

const AT = "2026-12-04T07:04:31.000Z";

function makeIteration(context: string): Iteration {
  return {
    id: "iter-1",
    issue_id: "issue-1",
    number: 1,
    context,
    review_context: "",
    is_review_need: false,
    steps: ["resolve"],
    status: TaskStatus.completed,
    created_at: AT,
    updated_at: AT,
  };
}

function renderCard(context: string) {
  return render(
    <IterationCard
      iteration={makeIteration(context)}
      isSelected={false}
      onSelect={() => {}}
      actions={{
        aborting: false,
        onAbort: () => {},
        abortError: null,
        repeatingId: null,
        onRepeat: () => {},
        queueingId: null,
        onQueue: () => {},
      }}
      files={{ files: [], onDelete: () => {}, deletingId: null }}
      stepRuns={{ status: AsyncStateStatus.empty }}
      live={{ statusByRun: {}, eventsByRun: {}, now: 0, refreshTick: 0 }}
      iterationError={undefined}
      agentsIteration={false}
      onExpandStep={() => {}}
    />,
  );
}

afterEach(cleanup);

describe("IterationCard — сворачиваемое описание", () => {
  it("по умолчанию показывает первые 5 строк и кнопку «Развернуть»", () => {
    renderCard("l1\nl2\nl3\nl4\nl5\nl6\nl7");

    const text = screen.getByTestId("iteration-context").textContent ?? "";
    expect(text).toBe("l1\nl2\nl3\nl4\nl5");
    expect(text).not.toContain("l6");

    const toggle = screen.getByTestId("iteration-context-toggle");
    expect(toggle).toHaveTextContent("Развернуть");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("разворачивает полное описание и сворачивает обратно", () => {
    renderCard("l1\nl2\nl3\nl4\nl5\nl6\nl7");

    fireEvent.click(screen.getByTestId("iteration-context-toggle"));
    expect(screen.getByTestId("iteration-context").textContent).toBe(
      "l1\nl2\nl3\nl4\nl5\nl6\nl7",
    );
    expect(screen.getByTestId("iteration-context-toggle")).toHaveTextContent(
      "Свернуть",
    );
    expect(screen.getByTestId("iteration-context-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    fireEvent.click(screen.getByTestId("iteration-context-toggle"));
    expect(screen.getByTestId("iteration-context").textContent).toBe(
      "l1\nl2\nl3\nl4\nl5",
    );
  });

  it("описание из 5 строк и короче показывается целиком, без кнопки", () => {
    renderCard("l1\nl2\nl3\nl4\nl5");
    expect(screen.getByTestId("iteration-context").textContent).toBe(
      "l1\nl2\nl3\nl4\nl5",
    );
    expect(screen.queryByTestId("iteration-context-toggle")).toBeNull();
  });

  it("клик по кнопке не выбирает итерацию", () => {
    let selected = 0;
    render(
      <IterationCard
        iteration={makeIteration("l1\nl2\nl3\nl4\nl5\nl6")}
        isSelected={false}
        onSelect={() => {
          selected += 1;
        }}
        actions={{
          aborting: false,
          onAbort: () => {},
          abortError: null,
          repeatingId: null,
          onRepeat: () => {},
          queueingId: null,
          onQueue: () => {},
        }}
        files={{ files: [], onDelete: () => {}, deletingId: null }}
        stepRuns={{ status: AsyncStateStatus.empty }}
        live={{ statusByRun: {}, eventsByRun: {}, now: 0, refreshTick: 0 }}
        iterationError={undefined}
        agentsIteration={false}
        onExpandStep={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("iteration-context-toggle"));
    expect(selected).toBe(0);
  });
});
