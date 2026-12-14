import { NextResponse, type NextRequest } from "next/server";

/**
 * Where an expired/invalid sign-in lands on its way back to the login page. The session cookie is HttpOnly
 * (so the browser can't clear it itself) and the API's own logout needs a valid session — which is exactly what
 * has just been lost — so the stale cookie is removed here, then the user is sent to sign in again.
 * Host-only cookie, same name/path it was issued with.
 */
export function GET(request: NextRequest) {
  const response = NextResponse.redirect(new URL("/login", request.url));
  response.cookies.set("tm_tenant_session", "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV !== "development" });
  return response;
}
