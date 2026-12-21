import "server-only";

import { createHash, createHmac, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { db } from "@/utils/supabase/server";

export type DashboardRole = "superuser" | "user";

export type DashboardSession = {
  userId: string;
  email: string;
  role: DashboardRole;
  boothId: string | null;
  boothName: string | null;
};

type SignedSessionPayload = {
  v: 2;
  userId: string;
  email: string;
  role: DashboardRole;
  boothId: string | null;
  boothName: string | null;
  pwv: string;
  exp: number;
};

const SESSION_COOKIE = "dashboard_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours

function normalizeRole(rawRole: string | undefined): DashboardRole | null {
  if (rawRole === "superuser" || rawRole === "user") return rawRole;
  return null;
}

function getSessionSecret(): string {
  const base =
    process.env.DASHBOARD_SESSION_SECRET ||
    process.env.BASIC_AUTH_SECRET ||
    process.env.CRON_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY;

  if (!base) {
    throw new Error("Missing server secret for dashboard session signing");
  }

  return createHash("sha256")
    .update(`memento-dashboard-session-v2:${base}`)
    .digest("hex");
}

function passwordVersion(passwordHash: string): string {
  return createHash("sha256")
    .update(`pwv:${passwordHash}`)
    .digest("hex")
    .slice(0, 16);
}

function signToken(encodedPayload: string): string {
  return createHmac("sha256", getSessionSecret())
    .update(encodedPayload)
    .digest("base64url");
}

function verifyToken(raw: string): SignedSessionPayload | null {
  const parts = raw.split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = signToken(encodedPayload);
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    ) as Partial<SignedSessionPayload>;

    const role = normalizeRole(parsed.role);
    if (
      parsed.v !== 2 ||
      !role ||
      !parsed.userId ||
      !parsed.email ||
      !parsed.pwv ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }

    return {
      v: 2,
      userId: parsed.userId,
      email: parsed.email,
      role,
      boothId: parsed.boothId ?? null,
      boothName: parsed.boothName ?? null,
      pwv: parsed.pwv,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export async function getDashboardSession(): Promise<DashboardSession | null> {
  const cookieStore = await cookies();
  const raw = cookieStore.get(SESSION_COOKIE)?.value;
  if (!raw) return null;

  const payload = verifyToken(raw);
  if (!payload) return null;

  try {
    const supabase = await db();
    const { data: user, error } = await supabase
      .from("dashboard_users")
      .select("id, email, role, booth_id, password_hash")
      .eq("id", payload.userId)
      .single();

    if (error || !user || !user.password_hash) return null;

    // Immediately invalidate sessions when a user's password is rotated or changed
    if (passwordVersion(user.password_hash) !== payload.pwv) return null;

    const role = normalizeRole(user.role);
    if (!role) return null;

    return {
      userId: user.id,
      email: user.email,
      role,
      boothId:
        user.booth_id !== null && user.booth_id !== undefined
          ? String(user.booth_id)
          : null,
      boothName: payload.boothName ?? null,
    };
  } catch {
    return null;
  }
}

export async function requireDashboardSession() {
  const session = await getDashboardSession();
  if (!session) redirect("/dashboard/login");
  return session;
}

export async function requireSuperuserSession() {
  const session = await requireDashboardSession();
  if (session.role !== "superuser") {
    redirect("/dashboard");
  }
  return session;
}

export async function setDashboardSession(
  session: DashboardSession,
  passwordHash: string
) {
  const payload: SignedSessionPayload = {
    v: 2,
    userId: session.userId,
    email: session.email,
    role: session.role,
    boothId: session.boothId,
    boothName: session.boothName,
    pwv: passwordVersion(passwordHash),
    exp: Date.now() + SESSION_TTL_MS,
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  const signature = signToken(encodedPayload);

  const cookieStore = await cookies();
  cookieStore.set({
    name: SESSION_COOKIE,
    value: `${encodedPayload}.${signature}`,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 12,
  });
}

export async function clearDashboardSession() {
  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE);
}
