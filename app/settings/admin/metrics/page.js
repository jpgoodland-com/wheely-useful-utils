"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ChevronRight, Download } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { addDays, formatChange, parseRange, summarize, toCsv } from "@/lib/metricsReport";

const today = () => new Date().toISOString().slice(0, 10);

async function fetchDays(from, to) {
  const res = await fetch(`/api/admin/metrics?from=${from}&to=${to}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Couldn't load the metrics.");
  return data.days;
}

/** Usage metrics for platform admins: 7/28-day totals and a CSV export. */
export default function UsageMetricsPage() {
  const router = useRouter();
  const { user, loading } = useAuth();
  const [end] = useState(today);
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!loading && !user) router.push("/login");
    else if (user && !user.isAdmin) router.push("/settings");
  }, [user, loading, router]);

  useEffect(() => {
    if (!user?.isAdmin) return;
    // Two 28-day periods: this one and the one before.
    fetchDays(addDays(end, -55), end)
      .then((days) => setSummary(summarize(days, end)))
      .catch((e) => setError(e.message));
  }, [user, end]);

  if (loading || !user) return <div className="text-center mt-8">Loading...</div>;
  if (!user.isAdmin) return null;

  return (
    <div>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings">Settings</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings/admin">Administration</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <span aria-current="page">Usage metrics</span>
      </nav>

      <div className="page-header">
        <h2>Usage metrics</h2>
      </div>
      <p>
        First-party counts of feature use, per UTC day. Active users are counted once per feature per day, so a
        period&apos;s figure is user-days, not distinct people.
      </p>

      <div role="status">{!summary && !error ? "Loading metrics…" : ""}</div>
      {error && <p role="alert">{error}</p>}

      {summary?.map((period) => (
        <section key={period.length} className="glass-panel mb-8" style={{ padding: "var(--panel-pad)" }} aria-labelledby={`period-${period.length}`}>
          <h3 id={`period-${period.length}`} style={{ marginTop: 0 }}>Last {period.length} days</h3>
          <div role="region" aria-labelledby={`period-${period.length}-caption`} tabIndex={0} style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", fontSize: "0.85rem", borderCollapse: "collapse" }}>
              <caption id={`period-${period.length}-caption`} style={{ textAlign: "left", paddingBottom: "0.5rem" }}>
                Totals for {period.current.from} to {period.current.to}, compared with {period.previous.from} to {period.previous.to}
              </caption>
              <thead>
                <tr>
                  <th scope="col" align="left">Metric</th>
                  <th scope="col" align="right">Last {period.length} days</th>
                  <th scope="col" align="right">Previous {period.length} days</th>
                  <th scope="col" align="right">Change</th>
                </tr>
              </thead>
              <tbody>
                {period.rows.map((row) => (
                  <tr key={row.id}>
                    <th scope="row" align="left" style={{ fontWeight: "normal" }}><code>{row.label}</code></th>
                    <td align="right">{row.current}</td>
                    <td align="right">{row.previous}</td>
                    <td align="right">{formatChange(row.current, row.previous)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}

      <CsvExport end={end} />
    </div>
  );
}

/** Downloads the daily counts for a chosen range (up to 400 days) as CSV. */
function CsvExport({ end }) {
  const [from, setFrom] = useState(() => addDays(end, -27));
  const [to, setTo] = useState(end);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const download = async (e) => {
    e.preventDefault();
    setMessage("");
    const range = parseRange(from, to);
    if (range.error) {
      setMessage(range.error);
      return;
    }
    setBusy(true);
    try {
      const csv = toCsv(await fetchDays(range.from, range.to));
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `usage-metrics-${range.from}-to-${range.to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setMessage("CSV downloaded.");
    } catch (err) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="glass-panel mb-8" style={{ padding: "var(--panel-pad)" }} aria-labelledby="csv-heading">
      <h3 id="csv-heading" style={{ marginTop: 0 }}>Export daily counts</h3>
      <form onSubmit={download} style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "flex-end" }}>
        <div>
          <label htmlFor="csv-from" className="form-label">From</label>
          <input id="csv-from" className="form-input" type="date" value={from} max={end} onChange={(e) => setFrom(e.target.value)} required />
        </div>
        <div>
          <label htmlFor="csv-to" className="form-label">To</label>
          <input id="csv-to" className="form-input" type="date" value={to} max={end} onChange={(e) => setTo(e.target.value)} required />
        </div>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          <Download size={16} aria-hidden="true" /> Download CSV
        </button>
      </form>
      <p role="status" style={{ marginBottom: 0 }}>{message}</p>
    </section>
  );
}
