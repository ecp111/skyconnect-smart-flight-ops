import { describe, it, expect, afterAll } from "vitest";
import request from "supertest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.js";
import { createSystem } from "../server/system.js";
import { createSimClock } from "../server/core.js";

// Final-assignment Part 6: login (1, 2), invalid input (4), database transaction (5), security

const PW = "SkyConnect!2026";
const { app, stop } = createApp({ paceMs: 0, latencyMs: 1 });
afterAll(() => stop());
const login = (body: Record<string, unknown>) => request(app).post("/api/auth/login").send(body);
const tokenFor = async (username: string, mfaCode?: string) =>
  (await login({ username, password: PW, ...(mfaCode ? { mfaCode } : {}) })).body.token as string;

describe("Test 1: successful login", () => {
  it("signs in a passenger with username and password and returns only their own profile", async () => {
    const res = await login({ username: "maria", password: PW });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: "maria", role: "PASSENGER", passengerId: "p-maria" });
    expect(JSON.stringify(res.body)).not.toMatch(/hash|salt/i);
  });

  it("signs in a controller with password plus MFA code", async () => {
    const res = await login({ username: "srivera", password: PW, mfaCode: "246810" });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe("OPS_CONTROLLER");
  });

  it("ends the session on sign-out", async () => {
    const t = await tokenFor("maria");
    await request(app).post("/api/auth/logout").set("Authorization", `Bearer ${t}`);
    expect((await request(app).get("/api/passenger/me").set("Authorization", `Bearer ${t}`)).status).toBe(401);
  });
});

describe("Test 2: invalid and unauthorized login", () => {
  it("rejects a wrong password with a generic message (doesn't reveal whether the user exists)", async () => {
    const wrongPw = await login({ username: "jbpierre", password: "nope" });
    const noUser = await login({ username: "nobody", password: "nope" });
    expect(wrongPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(wrongPw.body.message).toBe(noUser.body.message);
  });

  it("rejects a wrong MFA code for an elevated account", async () => {
    const res = await login({ username: "jellis", password: PW, mfaCode: "111111" });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("MFA_INVALID");
  });

  it("locks the account after 5 failed attempts, even if the 6th password is right", async () => {
    for (let i = 0; i < 5; i++) await login({ username: "apatel", password: "wrong" });
    const res = await login({ username: "apatel", password: PW });
    expect(res.status).toBe(423);
    expect(res.body.error).toBe("ACCOUNT_LOCKED");
  });

  it("stores passwords only as salted hashes", () => {
    const sys = createSystem({ clock: createSimClock(undefined, true) });
    const rows = sys.db.prepare(`SELECT password_hash, password_salt FROM app_user`).all() as any[];
    expect(rows.every((r) => r.password_hash !== PW && r.password_hash.length === 64)).toBe(true);
    expect(new Set(rows.map((r) => r.password_salt)).size).toBe(rows.length); // unique salt per user
  });

  it("records failed logins in the audit log", async () => {
    const t = await tokenFor("srivera", "246810");
    const audit = (await request(app).get("/api/audit").set("Authorization", `Bearer ${t}`)).body.audit as any[];
    expect(audit.some((a) => a.action === "LOGIN_FAILED")).toBe(true);
  });
});

describe("Test 4: invalid input is rejected with a clear message", () => {
  it("rejects a non-number delay instead of crashing (was a 500 error)", async () => {
    const t = await tokenFor("srivera", "246810");
    const res = await request(app).post("/api/flights/f-sc1042/delay").set("Authorization", `Bearer ${t}`).send({ delayMinutes: "abc" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "VALIDATION_ERROR", message: "Delay (minutes) must be a whole number" });
  });

  it("rejects a negative delay (was accepted and saved)", async () => {
    const t = await tokenFor("srivera", "246810");
    const res = await request(app).post("/api/flights/f-sc1042/delay").set("Authorization", `Bearer ${t}`).send({ delayMinutes: -500 });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/between 0 and 1440/);
  });

  it("rejects a badly formatted gate, missing login fields and malformed JSON", async () => {
    const t = await tokenFor("treed");
    const gate = await request(app).post("/api/flights/f-sc1042/gate").set("Authorization", `Bearer ${t}`).send({ gateCode: "gate 30; DROP TABLE" });
    expect(gate.status).toBe(400);
    expect((await login({ username: "maria" })).body.message).toBe("Password is required");
    const bad = await request(app).post("/api/auth/login").set("Content-Type", "application/json").send("{not json");
    expect(bad.status).toBe(400);
  });

  it("never sends internal error details to the browser", async () => {
    const t = await tokenFor("srivera", "246810");
    const res = await request(app).post("/api/flights/f-nope/delay").set("Authorization", `Bearer ${t}`).send({ delayMinutes: 10 });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(/at |\.ts|SQLITE/);
  });

  it("sets basic security headers", async () => {
    const res = await request(app).get("/api/sim");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("Test 5: database storage survives a restart", () => {
  it("keeps a confirmed rebooking after the app is closed and reopened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skyconnect-"));
    const dbPath = join(dir, "skyconnect.db");
    try {
      const first = createSystem({ clock: createSimClock(undefined, true), latencyMs: 1, dbPath });
      expect(first.fresh).toBe(true);
      first.flightOps.applyStatusUpdate({ flightId: "f-sc1042", source: "DISRUPTION_MGMT", delayMinutes: 120 });
      await first.bus.drain();
      const rb = await first.rebooking.request({ passengerId: "p-maria", newFlightId: "f-sc1046", actor: "u-maria" });
      expect(rb.status).toBe("CONFIRMED");
      await first.bus.drain();
      first.bus.close();
      first.db.close();

      const second = createSystem({ clock: createSimClock(undefined, true), latencyMs: 1, dbPath });
      expect(second.fresh).toBe(false); // not re-seeded
      expect((second.db.prepare(`SELECT status, sabre_booking_ref FROM rebooking WHERE request_id = ?`).get(rb.request_id) as any).status).toBe("CONFIRMED");
      expect((second.db.prepare(`SELECT flight_id FROM reservation_flight WHERE reservation_id = 'r-maria'`).get() as any).flight_id).toBe("f-sc1046");
      second.bus.close();
      second.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back everything when part of a transaction fails", () => {
    const sys = createSystem({ clock: createSimClock(undefined, true) });
    const before = (sys.db.prepare(`SELECT COUNT(*) n FROM operations_event`).get() as any).n;
    // D28 is occupied by SC 318, so the gate change fails after the transaction starts
    expect(() => sys.flightOps.changeGate({ flightId: "f-sc1042", gateCode: "D28", actor: "u-ctrl" })).toThrow();
    expect((sys.db.prepare(`SELECT COUNT(*) n FROM operations_event`).get() as any).n).toBe(before);
    expect((sys.db.prepare(`SELECT COUNT(*) n FROM gate_assignment WHERE flight_id = 'f-sc1042' AND active = 1`).get() as any).n).toBe(1);
  });
});
