/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

let mockPathname = "/dashboard";
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }));

let mockUser = { userId: "u1", username: "alice" };
const mockLogout = jest.fn();
jest.mock("@/lib/AuthContext", () => ({
  useAuth: () => ({ user: mockUser, logoutLocally: mockLogout }),
}));

import { Navigation } from "@/components/Navigation";

beforeEach(() => {
  jest.clearAllMocks();
  mockPathname = "/dashboard";
  mockUser = { userId: "u1", username: "alice" };
});

const toggle = () => screen.getByRole("button", { name: "Toggle menu" });
const nav = () => screen.getByRole("navigation", { name: "Main" });

describe("Navigation", () => {
  it("links the menu button to the menu and reports whether it is open", async () => {
    const user = userEvent.setup();
    render(<Navigation />);
    expect(toggle()).toHaveAttribute("aria-controls", nav().id);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(nav()).not.toHaveClass("nav-open");

    await user.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(nav()).toHaveClass("nav-open");

    await user.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on Escape and returns focus to the menu button", async () => {
    const user = userEvent.setup();
    render(<Navigation />);
    await user.click(toggle());
    screen.getByRole("link", { name: "Settings" }).focus();

    await user.keyboard("{Escape}");
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveFocus();
  });

  it("ignores Escape while the menu is closed", async () => {
    const user = userEvent.setup();
    render(<Navigation />);
    screen.getByRole("link", { name: "Settings" }).focus();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("link", { name: "Settings" })).toHaveFocus();
  });

  it("closes when the page changes", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Navigation />);
    await user.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");

    mockPathname = "/settings";
    rerender(<Navigation />);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("marks the current page", () => {
    mockPathname = "/settings";
    render(<Navigation />);
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
  });

  it("signs out and closes the menu", async () => {
    const user = userEvent.setup();
    render(<Navigation />);
    await user.click(toggle());
    await user.click(screen.getByRole("button", { name: "Logout" }));
    expect(mockLogout).toHaveBeenCalled();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("offers sign in and sign up when signed out", () => {
    mockUser = null;
    mockPathname = "/login";
    render(<Navigation />);
    expect(screen.getByRole("link", { name: "Login" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Sign Up" })).toHaveAttribute("href", "/signup");
  });
});
