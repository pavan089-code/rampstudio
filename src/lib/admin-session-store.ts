import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { ADMIN_SESSION_MAX_AGE } from "@/lib/admin-session";
import { getAdminDb } from "@/lib/firebase-admin";

const SESSION_COLLECTION = "_adminSessions";
const SESSION_PREFIX = /^v1\.[a-f0-9-]{36}\./;

export function getFirebaseSessionCookie(cookie: string) {
  const prefix = cookie.match(SESSION_PREFIX)?.[0];
  return prefix ? cookie.slice(prefix.length) : null;
}

function sessionDocument(cookie: string) {
  const id = createHash("sha256").update(cookie).digest("hex");
  return getAdminDb().collection(SESSION_COLLECTION).doc(id);
}

export async function registerAdminSession(firebaseCookie: string) {
  const cookie = `v1.${randomUUID()}.${firebaseCookie}`;
  await sessionDocument(cookie).create({
    expiresAt: new Date(Date.now() + ADMIN_SESSION_MAX_AGE * 1000),
  });
  return cookie;
}

export async function isRegisteredAdminSession(cookie: string) {
  if (!getFirebaseSessionCookie(cookie)) return false;

  const snapshot = await sessionDocument(cookie).get();
  const expiresAt = snapshot.data()?.expiresAt;
  return typeof expiresAt?.toMillis === "function" && expiresAt.toMillis() > Date.now();
}

export async function invalidateAdminSession(cookie: string) {
  if (!getFirebaseSessionCookie(cookie)) return;

  // A full issued cookie is the capability to invalidate that one session.
  // A deleted credential is never registered again.
  const ref = sessionDocument(cookie);
  if ((await ref.get()).exists) await ref.delete();
}
