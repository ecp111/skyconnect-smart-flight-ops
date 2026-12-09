import { AppError } from "../core.js";

/**
 * Input validation at the API gateway. Every request body is checked before it reaches a
 * service, and a bad value returns 400 VALIDATION_ERROR with a message saying what is wrong.
 */

const fail = (msg: string) => { throw new AppError(400, "VALIDATION_ERROR", msg); };

export function str(body: any, field: string, opts: { max?: number; min?: number; pattern?: RegExp; label?: string; optional?: boolean } = {}): string {
  const v = body?.[field];
  const label = opts.label ?? field;
  if (v === undefined || v === null || v === "") {
    if (opts.optional) return "";
    fail(`${label} is required`);
  }
  if (typeof v !== "string") fail(`${label} must be text`);
  const t = (v as string).trim();
  if (t.length < (opts.min ?? 1)) fail(`${label} is required`);
  if (t.length > (opts.max ?? 200)) fail(`${label} must be ${opts.max ?? 200} characters or fewer`);
  if (opts.pattern && !opts.pattern.test(t)) fail(`${label} is not in the right format`);
  return t;
}

export function int(body: any, field: string, opts: { min: number; max: number; label?: string }): number {
  const v = body?.[field];
  const label = opts.label ?? field;
  if (v === undefined || v === null || v === "") fail(`${label} is required`);
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n)) fail(`${label} must be a whole number`);
  if (n < opts.min || n > opts.max) fail(`${label} must be between ${opts.min} and ${opts.max}`);
  return n;
}

export function oneOf<T extends string>(body: any, field: string, allowed: readonly T[], label = field): T {
  const v = body?.[field];
  if (!allowed.includes(v)) fail(`${label} must be one of: ${allowed.join(", ")}`);
  return v as T;
}

export function bool(body: any, field: string): boolean | undefined {
  const v = body?.[field];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") fail(`${field} must be true or false`);
  return v;
}

export const ID = /^[a-z]+-[a-z0-9-]+$/i;
export const GATE = /^[A-Z]\d{1,2}$/;
