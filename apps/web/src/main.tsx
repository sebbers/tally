import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, NavLink, Route, Routes, useNavigate, useParams } from "react-router";
import { api, fetchMe, type Me } from "./api/client";
import { Join, Landing, SignIn } from "./pages/Entry";
import { PresenceList, RealtimeProvider } from "./realtime";
import { TransactionsPage } from "./pages/Transactions";
import { ReconcilePage } from "./recon/ReconcilePage";
import { RecurringPage } from "./recurring/RecurringPage";
import { ReportsPage } from "./reports/ReportsPage";
import { TourButton, TourProvider } from "./tour/Tour";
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

function OrgShell({ me }: { me: Me }) {
  const { orgId = "" } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api("POST", "/api/auth/logout"),
    onSuccess: () => {
      // clear() alone would leave the mounted "me" query showing the old user,
      // and "/" would redirect straight back into the company.
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      qc.setQueryData(["me"], null);
      void navigate("/", { replace: true });
    },
  });
  const org = me.orgs.find((o) => o.id === orgId);
  if (!org) return <Placeholder title="Company not found" what="It may have expired, or you're not a member." />;

  const links: [string, string][] = [
    ["reconcile", "Reconcile"],
    ["transactions", "Transactions"],
    ["recurring", "Recurring"],
    ["reports", "Reports"],
  ];
  return (
    <RealtimeProvider orgId={orgId}>
      <TourProvider orgId={orgId} isDemo={org.isDemo}>
        <div className="shell">
          <nav className="sidebar" aria-label="Main">
            <div className="brand">Tally</div>
            <div className="org-name" title={org.name}>
              <span className="org-label">{org.name}</span>
              {org.isDemo && <span className="badge">demo</span>}
            </div>
            {links.map(([to, label]) => (
              <NavLink
                key={to}
                to={`/o/${orgId}/${to}`}
                className={({ isActive }) => (isActive ? "nav active" : "nav")}
              >
                {label}
              </NavLink>
            ))}
            {org.isDemo && <TourButton />}
            <PresenceList />
            <div className="sidebar-foot">
              <span className="avatar" style={{ background: me.user.color }} aria-hidden />
              <span className="muted small">{me.user.displayName}</span>
              <button className="link" onClick={() => logout.mutate()}>
                Sign out
              </button>
            </div>
          </nav>
          <main className="content">
            <Routes>
              <Route index element={<Navigate to="reconcile" replace />} />
              <Route path="reconcile" element={<ReconcilePage orgId={orgId} />} />
              <Route path="transactions" element={<TransactionsPage orgId={orgId} />} />
              <Route path="recurring" element={<RecurringPage orgId={orgId} />} />
              <Route path="reports" element={<ReportsPage orgId={orgId} />} />
              <Route path="*" element={<Placeholder title="Not found" what="That page doesn't exist." />} />
            </Routes>
          </main>
        </div>
      </TourProvider>
    </RealtimeProvider>
  );
}

function App() {
  const me = useQuery({ queryKey: ["me"], queryFn: fetchMe });
  if (me.isPending) return <p className="muted pad">Loading…</p>;
  if (me.isError) return <p className="error pad">Tally's server isn't answering. Try again in a moment.</p>;
  const user = me.data;
  const home = user?.orgs[0] ? `/o/${user.orgs[0].id}/reconcile` : null;
  return (
    <Routes>
      <Route path="/signin" element={<SignIn />} />
      <Route path="/join" element={<Join />} />
      <Route path="/o/:orgId/*" element={user ? <OrgShell me={user} /> : <Navigate to="/" replace />} />
      <Route path="/" element={home ? <Navigate to={home} replace /> : <Landing />} />
      <Route path="*" element={<Placeholder title="Not found" what="That page doesn't exist." />} />
    </Routes>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
