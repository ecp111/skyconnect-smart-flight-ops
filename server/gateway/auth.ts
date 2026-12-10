import type { Request, Response, NextFunction } from "express";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { AppError } from "../core.js";
import type { DB } from "../db/index.js";

/**
 * API Gateway identity (NFR-SEC-02, NFR-SEC-04; Integration Architecture "How users connect").
 * - Accounts live in the APP_USER table; passwords are stored only as salted scrypt hashes.
 * - Wrong username or password gives the same message, so attackers can't tell which accounts exist.
 * - 5 failed attempts lock the account for 15 minutes.
 * - Elevated roles (scheduler, controller, admin) must also pass multi-factor authentication.
 * - Sessions expire after 8 hours and can be ended with sign-out.
 * All accounts are fictional demo accounts.
 */

export type Role = "PASSENGER" | "CREW" | "GATE_AGENT" | "CREW_SCHEDULER" | "OPS_CONTROLLER" | "ADMIN";
export const DEMO_PASSWORD = "SkyConnect!2026";
export const DEMO_MFA_CODE = "246810";
const ELEVATED: Role[] = ["CREW_SCHEDULER", "OPS_CONTROLLER", "ADMIN"];
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const SESSION_HOURS = 8;

export interface SessionUser { userId: string; username: string; displayName: string; role: Role; passengerId?: string; crewId?: string }

export const DEMO_ACCOUNTS: (Omit<SessionUser, "userId"> & { userId: string })[] = [
  { userId: "u-maria", username: "maria", displayName: "Maria Gonzalez (passenger, SC 1042)", role: "PASSENGER", passengerId: "p-maria" },
  { userId: "u-jb", username: "jbpierre", displayName: "Jean-Baptiste Pierre (passenger, SC 1042)", role: "PASSENGER", passengerId: "p-002" },
  { userId: "u-diaz", username: "ldiaz", displayName: "Capt. Luis Diaz (crew, SC 1042)", role: "CREW", crewId: "c-diaz" },
  { userId: "u-patel", username: "apatel", displayName: "Capt. Arjun Patel (reserve crew)", role: "CREW", crewId: "c-patel" },
  { userId: "u-brooks", username: "mbrooks", displayName: "Marcus Brooks (flight attendant, SC 1042)", role: "CREW", crewId: "c-brooks" },
  { userId: "u-gate", username: "treed", displayName: "Taylor Reed (gate agent, Concourse D)", role: "GATE_AGENT" },
  { userId: "u-sched", username: "jellis", displayName: "Jordan Ellis (crew scheduler)", role: "CREW_SCHEDULER" },
  { userId: "u-ctrl", username: "srivera", displayName: "Sam Rivera (operations controller)", role: "OPS_CONTROLLER" },
  { userId: "u-admin", username: "admin", displayName: "System administrator", role: "ADMIN" },
];

export function hashPassword(password: string, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(password, salt, 32).toString("hex") };
}

/** Insert the demo accounts (called by the seed). */
export function seedUsers(db: DB) {
  const ins = db.prepare(`INSERT INTO app_user (user_id, username, display_name, role, passenger_id, crew_id, password_salt, password_hash, mfa_required)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  for (const u of DEMO_ACCOUNTS) {
    const { salt, hash } = hashPassword(DEMO_PASSWORD);
    ins.run(u.userId, u.username, u.displayName, u.role, u.passengerId ?? null, u.crewId ?? null, salt, hash, ELEVATED.includes(u.role) ? 1 : 0);
  }
}

const sessions = new Map<string, { user: SessionUser; expiresAt: number }>();

export function login(db: DB, nowIso: string, p: { username: string; password: string; mfaCode?: string }) {
  const row = db.prepare(`SELECT * FROM app_user WHERE username = ?`).get(p.username.trim().toLowerCase()) as any;
  const invalid = () => new AppError(401, "INVALID_CREDENTIALS", "Incorrect username or password");
  if (!row) throw invalid();
  if (row.locked_until && row.locked_until > nowIso)
    throw new AppError(423, "ACCOUNT_LOCKED", `This account is locked after too many failed sign-in attempts. Try again in ${Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - new Date(nowIso).getTime()) / 60000))} minute(s) or ask an administrator.`);
  const attempt = Buffer.from(hashPassword(p.password, row.password_salt).hash, "hex");
  if (!timingSafeEqual(attempt, Buffer.from(row.password_hash, "hex"))) {
    const failed = row.failed_attempts + 1;
    const lock = failed >= MAX_FAILED ? new Date(new Date(nowIso).getTime() + LOCK_MINUTES * 60_000).toISOString() : null;
    db.prepare(`UPDATE app_user SET failed_attempts = ?, locked_until = ? WHERE user_id = ?`).run(lock ? 0 : failed, lock, row.user_id);
    if (lock) throw new AppError(423, "ACCOUNT_LOCKED", `This account is now locked for ${LOCK_MINUTES} minutes after ${MAX_FAILED} failed sign-in attempts.`);
    throw invalid();
  }
  if (row.mfa_required) {
    if (!p.mfaCode) throw new AppError(401, "MFA_REQUIRED", "This account has elevated access. Enter your 6-digit verification code.");
    if (p.mfaCode !== DEMO_MFA_CODE) throw new AppError(401, "MFA_INVALID", "That verification code is not valid");
  }
  db.prepare(`UPDATE app_user SET failed_attempts = 0, locked_until = NULL WHERE user_id = ?`).run(row.user_id);
  const user: SessionUser = { userId: row.user_id, username: row.username, displayName: row.display_name, role: row.role,
    passengerId: row.passenger_id ?? undefined, crewId: row.crew_id ?? undefined };
  const token = randomUUID();
  sessions.set(token, { user, expiresAt: Date.now() + SESSION_HOURS * 3_600_000 });
  return { token, user };
}

export function logout(req: Request) {
  sessions.delete(tokenOf(req));
}

const tokenOf = (req: Request) => (req.headers.authorization ?? "").replace(/^Bearer /, "");

export function authenticate(req: Request, _res: Response, next: NextFunction) {
  const s = sessions.get(tokenOf(req));
  if (!s) return next(new AppError(401, "NOT_SIGNED_IN", "Sign in first"));
  if (s.expiresAt < Date.now()) { sessions.delete(tokenOf(req)); return next(new AppError(401, "SESSION_EXPIRED", "Your session expired. Sign in again.")); }
  (req as any).user = s.user;
  next();
}

export const requireRole = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) => {
  const user = (req as any).user as SessionUser;
  if (!user || !roles.includes(user.role)) return next(new AppError(403, "FORBIDDEN", `Your role (${user?.role}) cannot do this`));
  next();
};

export const userOf = (req: Request) => (req as any).user as SessionUser;
