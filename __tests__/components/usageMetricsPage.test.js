/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));

let mockAuth;
jest.mock("@/lib/AuthContext", () => ({ useAuth: () => mockAuth }));

import UsageMetricsPage from "@/app/settings/admin/metrics/page";

const TODAY = new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

function respond(days, ok = true, status = 200) {
  return { ok, status, json: async () => (ok ? { days } : { error: "Forbidden" }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth = { user: { userId: "admin", isAdmin: true }, loading: false };
  global.fetch = jest.fn(async () => respond([
    { date: TODAY, counts: { "wheel.spun": 4, "active.wheel": 2 } },
    { date: daysAgo(7), counts: { "wheel.spun": 1 } },
  ]));
});

describe("usage metrics page", () => {
  it("loads 56 days and shows 7- and 28-day tables with the change", async () => {
    const { container } = render(<UsageMetricsPage />);
    const tables = await screen.findAllByRole("table", { name: /^Totals for .* compared with/ });
    expect(global.fetch).toHaveBeenCalledWith(`/api/admin/metrics?from=${daysAgo(55)}&to=${TODAY}`);
    expect(tables).toHaveLength(2);
    const [week] = tables;
    const spun = within(week).getByRole("row", { name: /wheel\.spun/ });
    expect(spun).toHaveTextContent("4");
    expect(spun).toHaveTextContent("+3 (+300%)");
    expect(within(tables[1]).getByRole("row", { name: /wheel\.spun/ })).toHaveTextContent("+5 (new)");
    expect(screen.getByRole("heading", { name: "Last 7 days" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Last 28 days" })).toBeInTheDocument();
    const results = await axe(container, { rules: { region: { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it("downloads the chosen range as CSV", async () => {
    const user = userEvent.setup();
    const created = [];
    global.URL.createObjectURL = jest.fn((blob) => {
      created.push(blob);
      return "blob:metrics";
    });
    global.URL.revokeObjectURL = jest.fn();
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<UsageMetricsPage />);
    await screen.findAllByRole("table");

    await user.click(screen.getByRole("button", { name: "Download CSV" }));
    expect(global.fetch).toHaveBeenLastCalledWith(`/api/admin/metrics?from=${daysAgo(27)}&to=${TODAY}`);
    expect(click).toHaveBeenCalled();
    const text = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(created[0]);
    });
    expect(text).toMatch(/^date,wheel\.created,/);
    expect(global.URL.revokeObjectURL).toHaveBeenCalledWith("blob:metrics");
    expect(screen.getByText("CSV downloaded.")).toBeInTheDocument();
  });

  it("checks the CSV range before asking the server", async () => {
    const user = userEvent.setup();
    render(<UsageMetricsPage />);
    await screen.findAllByRole("table");
    const calls = global.fetch.mock.calls.length;
    const from = screen.getByLabelText("From");
    await user.clear(from);
    await user.type(from, "2020-01-01");
    await user.click(screen.getByRole("button", { name: "Download CSV" }));
    expect(screen.getByText(/at most 400 days/)).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledTimes(calls);
  });

  it("shows the server's error when loading fails", async () => {
    global.fetch = jest.fn(async () => respond(null, false, 403));
    render(<UsageMetricsPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
  });

  it("sends non-admins to settings and signed-out visitors to sign in", () => {
    mockAuth = { user: { userId: "u1", isAdmin: false }, loading: false };
    const { container, unmount } = render(<UsageMetricsPage />);
    expect(container).toBeEmptyDOMElement();
    expect(mockPush).toHaveBeenCalledWith("/settings");
    unmount();
    mockAuth = { user: null, loading: false };
    render(<UsageMetricsPage />);
    expect(mockPush).toHaveBeenCalledWith("/login");
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
