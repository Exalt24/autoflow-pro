import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import ProtectedRoute from "@/components/ProtectedRoute";

const push = vi.fn();
const auth = { user: null as null | { id: string }, loading: false };

vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }));

const renderPage = () => render(<ProtectedRoute>private page</ProtectedRoute>);

describe("ProtectedRoute", () => {
  it("shows neither the page nor a redirect while the session is loading", () => {
    Object.assign(auth, { user: null, loading: true });
    renderPage();
    expect(screen.queryByText("private page")).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it("sends a signed out visitor to the login page and renders nothing", () => {
    Object.assign(auth, { user: null, loading: false });
    renderPage();
    expect(screen.queryByText("private page")).not.toBeInTheDocument();
    expect(push).toHaveBeenCalledWith("/login");
  });

  it("renders the page for a signed in user", () => {
    Object.assign(auth, { user: { id: "u1" }, loading: false });
    renderPage();
    expect(screen.getByText("private page")).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });
});
