import express, { type Request, type Response, type NextFunction } from "express";
import { createSystem, type System } from "./system.js";
import { AppError } from "./core.js";
import { deleteDatabase } from "./db/index.js";
import { authenticate, requireRole, login, logout, userOf, DEMO_ACCOUNTS, DEMO_MFA_CODE, DEMO_PASSWORD } from "./gateway/auth.js";
import { str, int, oneOf, bool, ID, GATE } from "./gateway/validate.js";
import { StormScenario } from "./scenario/storm.js";

/**
 * API Gateway: the single front door for the passenger app, crew app and staff dashboard.
 * Every request is authenticated, checked against the caller's role (NFR-SEC-02), and its
 * input is validated before it reaches a service.
 */

const STAFF = ["GATE_AGENT", "CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"] as const;
const ROLES_ASSIGNABLE = ["CAPTAIN", "FIRST_OFFICER", "FLIGHT_ATTENDANT"] as const;

export function createApp(opts: { paceMs?: number; latencyMs?: number; dbPath?: string } = {}) {
  const build = () => createSystem({ latencyMs: opts.latencyMs, dbPath: opts.dbPath });
  let sys: System = build();
  let scenario: StormScenario | null = null;
  const app = express();

  // Basic security hardening (NFR-SEC)
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.use(express.json({ limit: "50kb" }));

  const wrap = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = await fn(req, res);
      await sys.bus.drain();
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (e) { next(e); }
  };

  // ---- Identity ------------------------------------------------------------------------
  // Demo account list for the sign-in screen (fictional accounts; never real credentials)
  app.get("/api/auth/demo-accounts", (_req, res) => res.json({
    accounts: DEMO_ACCOUNTS.map((u) => ({ username: u.username, displayName: u.displayName, role: u.role,
      mfaRequired: ["CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"].includes(u.role) })),
    demoPassword: DEMO_PASSWORD, demoMfaCode: DEMO_MFA_CODE,
  }));
  app.post("/api/auth/login", wrap((req) => {
    const username = str(req.body, "username", { max: 40, label: "Username" });
    const password = str(req.body, "password", { max: 100, label: "Password" });
    const mfaCode = str(req.body, "mfaCode", { optional: true, pattern: /^\d{6}$/, label: "Verification code" }) || undefined;
    try {
      const out = login(sys.db, sys.ctx.now(), { username, password, mfaCode });
      sys.ctx.audit({ actor_id: out.user.userId, action: "LOGIN", entity_type: "USER", entity_id: out.user.userId, new_value: out.user.role });
      return out;
    } catch (e) {
      sys.ctx.audit({ actor_id: "anonymous", action: "LOGIN_FAILED", entity_type: "USER", entity_id: username.slice(0, 40),
        override_reason_code: (e as AppError).code });
      throw e;
    }
  }));

  // ---- Simulation controls (demo only, not part of the real system) --------------------
  const simState = () => ({
    sabreMode: sys.sims.sabre.mode, acarsUp: sys.sims.acars.up, weatherUp: sys.sims.weather.up, faaUp: sys.sims.faa.up,
    amadeusUp: sys.sims.amadeus.up, notifyUp: sys.sims.notify.up, hubOnline: sys.edge.online, clock: sys.ctx.now(),
    stormAlreadyRun: !!sys.db.prepare(`SELECT 1 FROM operations_event WHERE event_type = 'WEATHER_ALERT' LIMIT 1`).get(),
    scenario: scenario ? { running: scenario.running, done: scenario.done, error: scenario.error, steps: scenario.steps } : null,
  });
  app.get("/api/sim", (_req, res) => res.json(simState()));
  app.post("/api/sim", wrap(async (req) => {
    const b = req.body ?? {};
    if (b.sabreMode !== undefined) sys.sims.sabre.mode = oneOf(b, "sabreMode", ["normal", "slow", "timeout", "down"] as const);
    for (const k of ["acarsUp", "weatherUp", "faaUp", "amadeusUp", "notifyUp"] as const) {
      const v = bool(b, k);
      if (v !== undefined) (sys.sims as any)[k.replace("Up", "")].up = v;
    }
    const hub = bool(b, "hubOnline");
    if (hub === false) sys.edge.goOffline();
    let sync = null;
    if (hub === true) sync = await sys.edge.goOnline();
    return { ...simState(), sync };
  }));
  app.post("/api/sim/reset", wrap(() => {
    if (scenario?.running) throw new AppError(409, "SCENARIO_RUNNING", "Wait for the scenario to finish");
    sys.bus.close();
    deleteDatabase(sys.db, sys.dbPath);
    sys = build();
    scenario = null;
    return simState();
  }));
  app.post("/api/scenario/storm", wrap(() => {
    if (scenario?.running) throw new AppError(409, "ALREADY_RUNNING", "The storm scenario is already running");
    if (simState().stormAlreadyRun) throw new AppError(409, "RESET_FIRST", "The storm has already happened in this data. Press Reset demo first.");
    scenario = new StormScenario(sys, opts.paceMs);
    void scenario.run();
    return { started: true };
  }));

  // Everything below requires sign-in ------------------------------------------------------
  app.use("/api", authenticate);
  app.post("/api/auth/logout", (req, res) => { logout(req); res.json({ ok: true }); });
  app.get("/api/auth/me", (req, res) => res.json({ user: userOf(req) }));

  const pid = (req: Request) => str({ id: req.params.id }, "id", { pattern: ID, label: "ID", max: 60 });

  // ---- Flights and gates (FS-01, GO-05) -------------------------------------------------
  app.get("/api/flights", requireRole(...STAFF), wrap(() => ({ flights: sys.flightOps.listFlights(), gates: sys.flightOps.listGates(),
    hub: { online: sys.edge.online }, acarsUp: sys.sims.acars.up })));
  app.post("/api/flights/:id/gate", requireRole("GATE_AGENT", "OPS_CONTROLLER", "ADMIN"), wrap((req) => {
    const actor = userOf(req).userId;
    const flightId = pid(req);
    const gateCode = str(req.body, "gateCode", { pattern: GATE, max: 3, label: "Gate" }).toUpperCase();
    if (!sys.edge.online) return sys.edge.queueGateChange({ flightId, gateCode, actor });
    return sys.flightOps.changeGate({ flightId, gateCode, actor });
  }));
  app.post("/api/flights/:id/delay", requireRole("OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    sys.flightOps.applyStatusUpdate({ flightId: pid(req), source: "CONTROLLER",
      delayMinutes: int(req.body, "delayMinutes", { min: 0, max: 1440, label: "Delay (minutes)" }),
      cause: str(req.body, "cause", { optional: true, max: 30 }) || "OPERATIONAL", actor: userOf(req).userId })));
  app.post("/api/gates/:code/status", requireRole("OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    sys.flightOps.setGateStatus(str({ g: req.params.code }, "g", { pattern: GATE, label: "Gate" }),
      oneOf(req.body, "status", ["OPEN", "CLOSED"] as const), userOf(req).userId, str(req.body, "reason", { optional: true, max: 60 }) || "OPERATIONAL")));

  // ---- Crew (CM-01, CM-02, CM-03) -------------------------------------------------------
  app.get("/api/crew", requireRole("CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"), wrap(() => ({ crew: sys.crew.listCrew() })));
  app.get("/api/crew/me", requireRole("CREW"), wrap((req) => sys.crew.crewView(userOf(req).crewId!)));
  app.get("/api/crew/:id", requireRole("CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"), wrap((req) => sys.crew.crewView(pid(req))));
  app.get("/api/crew-candidates", requireRole("CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    ({ candidates: sys.crew.candidatesFor(str(req.query, "flightId", { pattern: ID }), oneOf(req.query, "role", ROLES_ASSIGNABLE)) })));
  app.post("/api/crew/assign", requireRole("CREW_SCHEDULER", "ADMIN"), wrap((req) => {
    const actor = userOf(req).userId;
    const flightId = str(req.body, "flightId", { pattern: ID, label: "Flight" });
    const crewId = str(req.body, "crewId", { pattern: ID, label: "Crew member" });
    const role = oneOf(req.body, "role", ROLES_ASSIGNABLE, "Role");
    const replaceAssignmentId = str(req.body, "replaceAssignmentId", { pattern: ID, optional: true }) || undefined;
    if (!sys.edge.online) return sys.edge.queueProvisionalCrew({ flightId, crewId, role, actor, replaceAssignmentId });
    const out = sys.crew.assign({ flightId, crewId, role, actor, replaceAssignmentId });
    if (out.status === "REJECTED") throw new AppError(403, "PART117_NO_OVERRIDE", `Blocked: ${out.compliance.violations[0].message}`);
    return out;
  }));

  // ---- Override console (DM-03, DM-05, NFR-SAFE-01) -------------------------------------
  app.get("/api/recommendations", requireRole("CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    ({ recommendations: sys.override.listRecommendations(req.query.status ? oneOf(req.query, "status", ["ALL", "OPEN", "ACCEPTED", "REJECTED"] as const) : "ALL") })));
  app.post("/api/recommendations/:id/decision", requireRole("CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    sys.override.decide({ recommendationId: pid(req), decision: oneOf(req.body, "decision", ["ACCEPT", "REJECT"] as const, "Decision"),
      actor: userOf(req).userId, reason: str(req.body, "reason", { max: 200, label: "A reason" }),
      chosenCrewId: str(req.body, "chosenCrewId", { pattern: ID, optional: true }) || undefined,
      gateCode: str(req.body, "gateCode", { pattern: GATE, optional: true }) || undefined })));
  app.post("/api/override/flight-status", requireRole("OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    sys.override.manualFlightStatus({ flightId: str(req.body, "flightId", { pattern: ID }), actor: userOf(req).userId,
      reason: str(req.body, "reason", { max: 200, label: "A reason" }),
      status: req.body.status ? oneOf(req.body, "status", ["SCHEDULED", "DELAYED", "CANCELLED", "BOARDING", "DEPARTED", "ARRIVED"] as const) : undefined,
      delayMinutes: req.body.delayMinutes !== undefined ? int(req.body, "delayMinutes", { min: 0, max: 1440 }) : undefined })));
  app.post("/api/override/crew", requireRole("OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    sys.override.forceCrewAssignment({ flightId: str(req.body, "flightId", { pattern: ID }), crewId: str(req.body, "crewId", { pattern: ID }),
      role: oneOf(req.body, "role", ROLES_ASSIGNABLE), actor: userOf(req).userId, reason: str(req.body, "reason", { max: 200, label: "A reason" }),
      replaceAssignmentId: str(req.body, "replaceAssignmentId", { pattern: ID, optional: true }) || undefined })));
  app.get("/api/audit", requireRole("OPS_CONTROLLER", "ADMIN"), wrap(() => ({ audit: sys.override.auditLog(200) })));

  // ---- Passengers (PP-01, PP-02, PP-05) -------------------------------------------------
  app.get("/api/passenger/me", requireRole("PASSENGER"), wrap((req) => sys.rebooking.passengerView(userOf(req).passengerId!)));
  app.post("/api/passenger/me/rebook", requireRole("PASSENGER"), wrap((req) =>
    sys.rebooking.request({ passengerId: userOf(req).passengerId!, newFlightId: str(req.body, "newFlightId", { pattern: ID, label: "New flight" }),
      actor: userOf(req).userId })));
  app.get("/api/rebookings", requireRole(...STAFF), wrap(() => ({ rebookings: sys.rebooking.list() })));
  app.post("/api/rebookings/reconcile", requireRole("GATE_AGENT", "OPS_CONTROLLER", "ADMIN"), wrap(async () => ({ checked: await sys.rebooking.reconcileAll() })));

  // ---- Events, notifications, analytics, edge -------------------------------------------
  app.get("/api/events", requireRole(...STAFF), wrap(() => ({ events: sys.bus.list(300) })));
  app.get("/api/notifications", requireRole(...STAFF), wrap(() => ({ notifications: sys.notification.list(200) })));
  app.get("/api/dead-letters", requireRole(...STAFF), wrap(() => ({ deadLetters: sys.db.prepare(`SELECT * FROM dead_letter ORDER BY created_at DESC`).all() })));
  app.get("/api/analytics", requireRole(...STAFF), wrap((req) => sys.analytics.get(req.query.live === "1" && ["OPS_CONTROLLER", "ADMIN"].includes(userOf(req).role))));
  app.get("/api/edge", requireRole(...STAFF), wrap(() => sys.edge.status()));
  app.post("/api/edge/conflicts/:id/resolve", requireRole("GATE_AGENT", "OPS_CONTROLLER", "ADMIN"), wrap((req) =>
    sys.edge.resolveGateConflict(pid(req), str(req.body, "gateCode", { pattern: GATE, label: "Gate" }).toUpperCase(), userOf(req).userId)));

  // ---- Errors ---------------------------------------------------------------------------
  app.use("/api", (err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "VALIDATION_ERROR", message: "Request body is not valid JSON" });
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "TOO_LARGE", message: "Request is too large" });
    console.error(err);
    // Never leak internal details (stack traces, SQL) to the client
    res.status(500).json({ error: "INTERNAL", message: "Something went wrong. The error was logged." });
  });

  // Background jobs: reconcile unconfirmed rebookings, refresh the edge snapshot
  const timers = [
    setInterval(() => { void sys.rebooking.reconcileAll(); }, 5000),
    setInterval(() => sys.edge.refreshSnapshot(), 15000),
  ];
  const stop = () => timers.forEach(clearInterval);

  return { app, system: () => sys, stop };
}
