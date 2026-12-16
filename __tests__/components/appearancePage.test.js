/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));

let mockUser = { userId: "u1", username: "alice" };
const mockRefreshUser = jest.fn(async () => mockUser);
jest.mock("@/lib/AuthContext", () => ({
  useAuth: () => ({ user: mockUser, loading: false, refreshUser: mockRefreshUser }),
}));

import AppearanceSettingsPage from "@/app/settings/appearance/page";

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { userId: "u1", username: "alice" };
  document.cookie = "theme=; Path=/; Max-Age=0";
  delete document.documentElement.dataset.theme;
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
});

describe("Appearance settings", () => {
  it("offers the three themes as a labelled radio group, with system selected by default", () => {
    render(<AppearanceSettingsPage />);
    expect(screen.getByRole("group", { name: "Theme" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "System" })).toHaveAccessibleDescription("Match your device's setting.");
    expect(screen.getByRole("radio", { name: "Light" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Dark" })).not.toBeChecked();
    expect(screen.getByText(/Your device is currently using the dark theme/)).toBeInTheDocument();
  });

  it("applies a choice at once and saves it to the account", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettingsPage />);
    await user.click(screen.getByRole("radio", { name: "Light" }));

    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.cookie).toContain("theme=light");
    expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
    expect(global.fetch).toHaveBeenCalledWith("/api/auth/preferences", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ themePreference: "light" }),
    }));
    expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
    expect(mockRefreshUser).toHaveBeenCalled();
  });

  it("keeps the choice on this device and says so when saving fails", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, json: async () => ({}) }));
    const user = userEvent.setup();
    render(<AppearanceSettingsPage />);
    await user.click(screen.getByRole("radio", { name: "Dark" }));

    expect(document.documentElement.dataset.theme).toBe("dark");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("couldn't save it to your account"));
  });

  it("can be used from the keyboard", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettingsPage />);
    screen.getByRole("radio", { name: "System" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("sends signed-out visitors to the login page", () => {
    mockUser = null;
    render(<AppearanceSettingsPage />);
    expect(mockPush).toHaveBeenCalledWith("/login");
  });
});
