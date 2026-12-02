/** Signed-out pages: landing (demo + email sign-in), the magic-link landing, and invite joining. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, ApiError } from "../api/client";

function errorText(e: unknown) {
  return e instanceof ApiError ? e.message : "Something went wrong. Try again.";
}

export function Landing() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const demo = useMutation({
    mutationFn: () => api<{ orgId: string }>("POST", "/api/demo"),
    onSuccess: async ({ orgId }) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      void navigate(`/o/${orgId}/reconcile`);
    },
  });
  const link = useMutation({ mutationFn: (e: string) => api("POST", "/api/auth/magic-link", { email: e }) });

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    link.mutate(email);
  };

  return (
    <section className="landing">
      <h1>Know where your money went, and that it all adds up.</h1>
      <p className="muted">
        Tally matches every Stripe payout to the bank deposit it became, explains each payout line by line, finds
        recurring charges and price increases, and lets your team categorize together in real time.
      </p>
      <div className="entry-actions">
        <button className="primary" onClick={() => demo.mutate()} disabled={demo.isPending}>
          {demo.isPending ? "Building your demo company…" : "Try the demo company"}
        </button>
        <span className="muted small">
          No sign-up. A private copy of a fictional coffee roaster, kept for 24 hours.
        </span>
      </div>
      {demo.isError && <p className="error">{errorText(demo.error)}</p>}

      <form className="signin" onSubmit={submit}>
        <label htmlFor="email">Or sign in with your email</label>
        <div className="row">
          <input
            id="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com"
          />
          <button type="submit" disabled={link.isPending}>
            Send link
          </button>
        </div>
        {link.isSuccess && <p className="muted small">Check your email for a sign-in link. It works for 15 minutes.</p>}
        {link.isError && <p className="error">{errorText(link.error)}</p>}
      </form>
    </section>
  );
}

/** Redeems a token from the URL exactly once, even under StrictMode's double effects. */
function useRedeem<T>(run: (token: string) => Promise<T>) {
  const [params] = useSearchParams();
  const token = params.get("token");
  const started = useRef(false);
  const [state, setState] = useState<{ done?: T; error?: string }>({});
  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    run(token).then(
      (done) => setState({ done }),
      (e: unknown) => setState({ error: errorText(e) }),
    );
  }, [token, run]);
  return { token, ...state };
}

export function SignIn() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { token, done, error } = useRedeem(
    useRef((t: string) => api("POST", "/api/auth/verify", { token: t })).current,
  );
  useEffect(() => {
    if (done) void qc.invalidateQueries({ queryKey: ["me"] }).then(() => navigate("/", { replace: true }));
  }, [done, qc, navigate]);
  if (!token || error) {
    return (
      <section className="page">
        <h1>Sign-in link didn't work</h1>
        <p className="muted">{error ?? "This link is missing its token."}</p>
        <Link to="/">Back to the start</Link>
      </section>
    );
  }
  return <p className="muted">Signing you in…</p>;
}

export function Join() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const token = params.get("token");
  const [name, setName] = useState("");
  const join = useMutation({
    mutationFn: () =>
      api<{ orgId: string }>("POST", "/api/invites/accept", { token, displayName: name.trim() || undefined }),
    onSuccess: async ({ orgId }) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      void navigate(`/o/${orgId}/reconcile`, { replace: true });
    },
  });
  if (!token) {
    return (
      <section className="page">
        <h1>Invite link incomplete</h1>
        <Link to="/">Back to the start</Link>
      </section>
    );
  }
  return (
    <section className="landing">
      <h1>You've been invited to a company on Tally</h1>
      <form
        className="signin"
        onSubmit={(e) => {
          e.preventDefault();
          join.mutate();
        }}
      >
        <label htmlFor="name">Your name, as teammates will see it</label>
        <div className="row">
          <input id="name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Sam" />
          <button className="primary" type="submit" disabled={join.isPending}>
            Join
          </button>
        </div>
        {join.isError && <p className="error">{errorText(join.error)}</p>}
      </form>
    </section>
  );
}
