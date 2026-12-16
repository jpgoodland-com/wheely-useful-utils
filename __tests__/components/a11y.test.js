/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";

/**
 * axe checks for components in states the page-level e2e scan doesn't open
 * (dialogs, the open phone menu), plus keyboard behaviour of the coin
 * editor dialog. jsdom has no layout, so colour contrast is checked in
 * e2e/a11y.spec.js instead.
 */

jest.mock("@/lib/clientImage", () => ({ processImageFile: jest.fn() }));
jest.mock("next/navigation", () => ({ usePathname: () => "/dashboard", useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/AuthContext", () => ({
  useAuth: () => ({ user: { userId: "u1", username: "alice" }, loading: false, logoutLocally: jest.fn(), refreshUser: jest.fn() }),
}));

import { Modal } from "@/components/Modal";
import { CoinEditorModal } from "@/components/CoinEditorModal";
import { Navigation } from "@/components/Navigation";
import AppearanceSettingsPage from "@/app/settings/appearance/page";

const NEW_COIN = {
  name: "My Coin",
  style: "classic",
  headsColor: "#3b82f6",
  tailsColor: "#ec4899",
  rimColor: "#e5e5ec",
  heads: { type: "text", value: "H" },
  tails: { type: "text", value: "T" },
};

async function expectNoViolations(container) {
  const results = await axe(container, { rules: { region: { enabled: false } } });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
}

beforeEach(() => {
  window.matchMedia = jest.fn(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
});

describe("accessibility of components", () => {
  it("Modal", async () => {
    const { container } = render(
      <Modal title="Edit plan" onClose={jest.fn()} footer={<button type="button">Save</button>}>
        <label htmlFor="n">Name</label>
        <input id="n" />
      </Modal>
    );
    await expectNoViolations(container);
  });

  it("Navigation with the phone menu open", async () => {
    const user = userEvent.setup();
    const { container } = render(<Navigation />);
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await expectNoViolations(container);
  });

  it("Appearance settings", async () => {
    const { container } = render(<AppearanceSettingsPage />);
    await expectNoViolations(container);
  });

  describe("CoinEditorModal", () => {
    it("has no axe violations and every field is named", async () => {
      const { container } = render(<CoinEditorModal config={NEW_COIN} onSave={jest.fn()} onClose={jest.fn()} isSaving={false} error="" />);
      await expectNoViolations(container);
      expect(screen.getByRole("dialog", { name: "Create Custom Coin" })).toHaveAttribute("aria-modal", "true");
      expect(screen.getByRole("textbox", { name: /Coin Name/ })).toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: /Rim & Edge Style/ })).toBeInTheDocument();
      expect(screen.getByLabelText("Heads Background colour")).toBeInTheDocument();
      expect(screen.getByRole("group", { name: /Start from a template/ })).toBeInTheDocument();
    });

    it("moves focus inside, keeps Tab there, closes on Escape and returns focus", async () => {
      const user = userEvent.setup();
      const onClose = jest.fn();
      // Stands in for the button that opened the editor.
      const opener = document.createElement("button");
      document.body.appendChild(opener);
      opener.focus();

      const { unmount } = render(
        <CoinEditorModal config={NEW_COIN} onSave={jest.fn()} onClose={onClose} isSaving={false} error="" />
      );
      const dialog = screen.getByRole("dialog", { name: "Create Custom Coin" });
      expect(dialog).toContainElement(document.activeElement);

      for (let i = 0; i < 40; i++) await user.tab();
      expect(dialog).toContainElement(document.activeElement);

      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalled();

      unmount();
      expect(opener).toHaveFocus();
      opener.remove();
    });
  });
});
