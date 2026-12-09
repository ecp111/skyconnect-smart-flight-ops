import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, setToken, type ApiError, type User } from "../api";

// ---- Session (simulated single sign-on) ---------------------------------------------------

interface Session {
  user: User | null;
  signIn: (username: string, password: string, mfaCode?: string) => Promise<void>;
  signOut: () => void;
  notify: (msg: string, err?: boolean) => void;
}
export const SessionCtx = createContext<Session>(null as any);
export const useSession = () => useContext(SessionCtx);

export function Toast({ msg, err, onDone }: { msg: string; err?: boolean; onDone: () => void }) {
  // depend only on the message, so background polling re-renders don't restart the timer
  useEffect(() => { const t = setTimeout(onDone, err ? 6000 : 3500); return () => clearTimeout(t); }, [msg, err]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className={`toast ${err ? "err" : ""}`}>{msg}</div>;
}

interface DemoAccount { username: string; displayName: string; role: string; mfaRequired: boolean }

/**
 * Shows children only for the allowed roles; otherwise shows the sign-in form.
 * Username + password for everyone, plus a 6-digit code for elevated roles (NFR-SEC-04).
 */
export function RoleGate({ roles, children, title }: { roles: string[]; children: ReactNode; title: string }) {
  const { user, signIn } = useSession();
  const [demo, setDemo] = useState<{ accounts: DemoAccount[]; demoPassword: string; demoMfaCode: string } | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api("/auth/demo-accounts").then(setDemo).catch(() => {}); }, []);
  if (user && roles.includes(user.role)) return <>{children}</>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    // client-side checks first; the server validates again
    if (!username.trim() || !password) return setError("Enter your username and password.");
    if (needCode && !/^\d{6}$/.test(code)) return setError("The verification code is 6 digits.");
    setBusy(true);
    try {
      await signIn(username, password, needCode ? code : undefined);
    } catch (err) {
      const ae = err as ApiError;
      if (ae.code === "MFA_REQUIRED") { setNeedCode(true); setError(null); }
      else setError(ae.message);
    } finally { setBusy(false); }
  };
  const fill = (a: DemoAccount) => { setUsername(a.username); setPassword(demo!.demoPassword); setCode(""); setNeedCode(false); setError(null); };
  const fit = demo?.accounts.filter((a) => roles.includes(a.role)) ?? [];

  return (
    <div className="grid cols-2" style={{ gridTemplateColumns: "minmax(320px, 420px) minmax(280px, 1fr)", alignItems: "start" }}>
      <form className="card" onSubmit={submit} noValidate aria-label="Sign in">
        <h2>{title}</h2>
        <p className="muted small" style={{ marginTop: 0 }}>
          {user ? `You're signed in as ${user.displayName}, whose role can't open this screen. ` : ""}
          Sign in through the API gateway. Each role only sees the data it needs (NFR-SEC-02).
        </p>
        <label className="field"><span>Username</span>
          <input autoComplete="username" value={username} onChange={(e) => { setUsername(e.target.value); setNeedCode(false); }} /></label>
        <label className="field"><span>Password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {needCode && (
          <div className="field">
            <label htmlFor="mfa-code">Verification code <span className="pill info" aria-hidden="true">MFA</span></label>
            <input id="mfa-code" inputMode="numeric" maxLength={6} value={code} aria-describedby="mfa-help"
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />
            <span id="mfa-help" className="small muted">This account has elevated access, so it needs a second step (NFR-SEC-04).</span>
          </div>
        )}
        {error && <div className="banner bad small" role="alert" style={{ margin: "4px 0 10px" }}>{error}</div>}
        <button className="btn primary" type="submit" disabled={busy} style={{ width: "100%" }}>{busy ? "Signing in…" : needCode ? "Verify and sign in" : "Sign in"}</button>
      </form>
      <div className="card">
        <h3>Demo accounts for this screen</h3>
        <p className="small muted" style={{ marginTop: 0 }}>All accounts are fictional. Password for every demo account: <code>{demo?.demoPassword}</code>
          {fit.some((a) => a.mfaRequired) && <> · verification code: <code>{demo?.demoMfaCode}</code></>}</p>
        <div className="userlist">
          {fit.map((a) => (
            <button key={a.username} type="button" className="btn userbtn" onClick={() => fill(a)}>
              <span><b className="mono">{a.username}</b> <span className="small muted">{a.displayName}</span></span>
              {a.mfaRequired ? <span className="pill info">MFA</span> : <span className="pill muted">fill</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function useSessionState() {
  const [user, setUser] = useState<User | null>(null);
  const [toast, setToastState] = useState<{ msg: string; err?: boolean } | null>(null);
  const session: Session = {
    user,
    notify: (msg, err) => setToastState({ msg, err }),
    signIn: async (username, password, mfaCode) => {
      const out = await api<{ token: string; user: User }>("/auth/login", { username, password, ...(mfaCode ? { mfaCode } : {}) });
      setToken(out.token);
      setUser(out.user);
    },
    signOut: () => { void api("/auth/logout", {}).catch(() => {}); setToken(null); setUser(null); },
  };
  return { session, toast, clearToast: () => setToastState(null) };
}

// ---- Small display helpers ------------------------------------------------------------------

export function FlightStatus({ status, delay, stale }: { status: string; delay?: number; stale?: boolean }) {
  const cls = status === "CANCELLED" ? "bad" : status === "DELAYED" ? "warn" : status === "ARRIVED" || status === "DEPARTED" ? "muted" : "ok";
  return (
    <span className="row" style={{ gap: 6 }}>
      <span className={`pill ${cls}`}>{status === "DELAYED" && delay ? `Delayed +${delay}m` : status.toLowerCase()}</span>
      {stale && <span className="pill muted" title="ACARS feed unavailable: last known status">stale</span>}
    </span>
  );
}

export const Req = ({ ids }: { ids: string }) => <span className="req">{ids}</span>;

export function Kpi({ v, l, tone }: { v: ReactNode; l: string; tone?: string }) {
  return (
    <div className="card tight kpi">
      <span className="v" style={tone ? { color: `var(--${tone})` } : undefined}>{v}</span>
      <span className="l">{l}</span>
    </div>
  );
}
