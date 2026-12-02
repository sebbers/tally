import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, NavLink, Route, Routes } from "react-router";
import "./styles.css";

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } });

function Placeholder({ title, what }: { title: string; what: string }) {
  return (
    <section className="page">
      <h1>{title}</h1>
      <p className="muted">{what}</p>
    </section>
  );
}

function Landing() {
  return (
    <section className="landing">
      <h1>Know where your money went, and that it all adds up.</h1>
      <p className="muted">
        Tally matches every Stripe payout to the bank deposit it became, explains each payout line by line, finds
        recurring charges and price increases, and lets your team categorize together in real time.
      </p>
      <button className="primary" disabled title="Coming in Phase 1">
        Try the demo company
      </button>
    </section>
  );
}

function Shell() {
  const links: [string, string][] = [
    ["/reconcile", "Reconcile"],
    ["/transactions", "Transactions"],
    ["/recurring", "Recurring"],
    ["/reports", "Reports"],
  ];
  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main">
        <div className="brand">Tally</div>
        {links.map(([to, label]) => (
          <NavLink key={to} to={to} className={({ isActive }) => (isActive ? "nav active" : "nav")}>
            {label}
          </NavLink>
        ))}
      </nav>
      <main className="content">
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route
            path="/reconcile"
            element={<Placeholder title="Reconcile" what="Payouts, their deposits and the exceptions." />}
          />
          <Route path="/transactions" element={<Placeholder title="Transactions" what="Every transaction, fast." />} />
          <Route
            path="/recurring"
            element={<Placeholder title="Recurring" what="Subscriptions, bills and price changes." />}
          />
          <Route path="/reports" element={<Placeholder title="Reports" what="Month-end cash in and out." />} />
          <Route path="*" element={<Placeholder title="Not found" what="That page doesn't exist." />} />
        </Routes>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Shell />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
