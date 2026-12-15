export const metadata = {
  title: "Privacy Policy",
  description: "Privacy Policy and Data Handling Practices",
};

export default function PrivacyPage() {
  return (
    <div style={{ maxWidth: "800px", margin: "0 auto", padding: "2rem 1rem" }}>
      <div className="glass-panel" style={{ padding: "3rem" }}>
        <h1 style={{ marginBottom: "2rem", color: "var(--accent-blue)" }}>Privacy Policy</h1>
        
        <div style={{ display: "flex", flexDirection: "column", gap: "1.5rem", lineHeight: "1.6", color: "var(--text-color)" }}>
          <section>
            <h2 style={{ fontSize: "1.25rem", marginBottom: "0.75rem", color: "var(--accent-pink)" }}>1. Data Collection and Usage</h2>
            <p>
              We only collect the minimum amount of information necessary to provide you with the &quot;Wheely Useful Utils!&quot; service. 
              This includes your account credentials and the configuration data for the wheels you create. 
              <strong> We strictly do not share, sell, or rent any of your personal or configuration data to any external or third parties.</strong>
            </p>
          </section>

          <section>
            <h2 style={{ fontSize: "1.25rem", marginBottom: "0.75rem", color: "var(--accent-pink)" }}>2. Security and Encryption</h2>
            <p>
              Your security is our priority. All account and configuration data is <strong>encrypted at rest and stored securely on Amazon Web Services (AWS)</strong> using our own customer-managed AWS Key Management Service (KMS) keys. 
              Communication between your browser and our servers is strictly enforced via HTTPS to ensure your data is encrypted in transit.
            </p>
          </section>

          <section>
            <h2 style={{ fontSize: "1.25rem", marginBottom: "0.75rem", color: "var(--accent-pink)" }}>3. Account Deletion and Data Control</h2>
            <p>
              You have complete control over your data. At any time, you can permanently delete your account and all associated data directly from the application.
            </p>
            <p style={{ marginTop: "0.5rem" }}>
              To do so, simply navigate to your <strong>Dashboard</strong>, scroll to the <strong>Account Settings</strong> section, and select <strong>&quot;Delete Account&quot;</strong>. 
              This immediately removes your user profile, authentication credentials, and all wheels/categories you have created from our live databases. Copies in our encrypted backups expire within 35 days (see section 4).
            </p>
          </section>

          <section id="data-retention">
            <h2 style={{ fontSize: "1.25rem", marginBottom: "0.75rem", color: "var(--accent-pink)" }}>4. Data Retention</h2>
            <p>
              We keep the data needed to run the tools you use for as long as your account exists. When you delete your account, or a wheel, coin or plan, we remove it from our live databases straight away.
            </p>
            <p style={{ marginTop: "0.5rem" }}>
              Our databases keep encrypted point-in-time backups so we can recover the service after a mistake or an outage. Deleted data stays in those backups for up to 35 days and then expires automatically. Only the site operator can reach the backups, through access-controlled and audited AWS tools.
            </p>
            <p style={{ marginTop: "0.5rem" }}>
              Operational and security logs, which include IP addresses and request details, are kept for up to 1 year and then deleted automatically. They never contain passwords or sign-in tokens.
            </p>
            <p style={{ marginTop: "0.5rem" }}>
              Security audit records (for example sign-ins, password changes and admin actions) are kept for about 13 months (400 days) and then deleted automatically. They are kept even after you delete your account, as a record of security events. They hold short ids and outcomes, never passwords, tokens or what you typed.
            </p>
            <p style={{ marginTop: "0.5rem" }}>
              We keep aggregate, first-party feature usage counts (for example how many wheels were spun or plans exported each day) to improve the product, with no cookies, no third parties and no per-person history. The kept counts contain no personal data and are kept for about 13 months (400 days). To count daily active users without storing user IDs, we write a short-lived daily deduplication marker keyed by a non-exportable AWS KMS key. Those markers expire after 2 days, but because automatic deletion can take a few extra days and encrypted point-in-time backups last 35 days, a marker could in theory be linked to an account for up to about 40 days, and only through audited AWS backup and key controls.
            </p>
          </section>

          <section>
            <h2 style={{ fontSize: "1.25rem", marginBottom: "0.75rem", color: "var(--accent-pink)" }}>5. Cookies and Session Management</h2>
            <p>
              We use a secure, HTTP-only cookie (`session`) solely for the purpose of maintaining your active login session. It holds a random identifier; the session itself is stored on our servers, so signing out or changing your password ends it everywhere.
            </p>
            <p style={{ marginTop: "0.5rem" }}>
              While you sign in, a few short-lived, HTTP-only cookies may also be set: `mfa_challenge` (5 minutes) while we wait for your second factor, and `oauth_state`, `oauth_nonce`, `oauth_verifier` and `oauth_next` (10 minutes) while you sign in with an external provider. A `theme` cookie remembers whether you chose the light, dark or system theme. We do not use any third-party tracking cookies, analytics, or advertising pixels.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
