import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ExecutionList } from "@/components/execution/ExecutionList";
import type { Execution } from "@/lib/api";

const list = vi.fn();
const remove = vi.fn();

vi.mock("@/lib/api", () => ({ executionsApi: { list: (q: unknown) => list(q), delete: (id: string) => remove(id) } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const run = {
  id: "run-1",
  status: "failed",
  started_at: "2026-01-05T08:00:00.000Z",
  error_message: "Selector #buy was not found",
} as unknown as Execution;

const renderList = () =>
  render(<ExecutionList initialExecutions={[]} initialTotal={0} initialPage={1} initialLimit={10} />);

describe("ExecutionList", () => {
  it("shows a run with its error message once the request answers", async () => {
    list.mockResolvedValue({ executions: [run], total: 1 });
    renderList();
    expect(await screen.findByText("Selector #buy was not found")).toBeInTheDocument();
  });

  it("says there are no runs when the answer is empty", async () => {
    list.mockResolvedValue({ executions: [], total: 0 });
    renderList();
    expect(await screen.findByText("No executions found")).toBeInTheDocument();
  });

  it("asks the API for one status when the filter changes", async () => {
    list.mockResolvedValue({ executions: [], total: 0 });
    renderList();
    await userEvent.selectOptions(screen.getByTitle("Filter by Status"), "failed");
    await waitFor(() => expect(list).toHaveBeenLastCalledWith({ page: 1, limit: 10, status: "failed" }));
  });

  it("reports a failed load instead of claiming there are no runs, and retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    list.mockRejectedValueOnce(new Error("503")).mockResolvedValue({ executions: [run], total: 1 });
    renderList();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load executions");
    expect(screen.queryByText("No executions found")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Selector #buy was not found")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("deletes a run only after the confirmation, then reloads", async () => {
    list.mockResolvedValue({ executions: [run], total: 1 });
    remove.mockResolvedValue(undefined);
    renderList();

    await userEvent.click(await screen.findByRole("button", { name: "Delete execution" }));
    expect(remove).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(remove).toHaveBeenCalledWith("run-1");
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });
});
