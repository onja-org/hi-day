import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { BACKEND_ORIGIN } from "@/lib/backendOrigin";
import {
  APP_SOURCE_PARAM,
  IOS_APP_COOKIE,
  IOS_APP_SOURCE,
} from "@/lib/iosAppSession";

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

// The access-token cookie is short-lived relative to the refresh token
// (ACCESS_TOKEN_TTL_DAYS, backend/.env) so sessions stay safe after a
// password reset revokes them. Without this, a valid refresh token wouldn't
// do anything for page loads — the server-side isAuthenticated() check only
// reads cookies, it can't call /auth/refresh and set new ones (Server
// Components can't write outgoing cookies). Proxy can.
export async function proxy(request: NextRequest) {
  if (request.nextUrl.searchParams.get(APP_SOURCE_PARAM) === IOS_APP_SOURCE) {
    return rememberIosApp(request);
  }

  if (request.cookies.has("access_token")) {
    return NextResponse.next();
  }

  const refreshToken = request.cookies.get("refresh_token");
  if (!refreshToken) {
    return NextResponse.next();
  }

  try {
    // This runs server-side (Node.js runtime), so it must hit the backend's
    // real origin directly — API_URL's "/api/backend" rewrite path only
    // resolves relative to a browser's own location, not from here.
    const refreshResponse = await fetch(`${BACKEND_ORIGIN}/auth/refresh`, {
      method: "POST",
      headers: refreshHeaders(request),
    });

    // The token is spent, so drop it — otherwise every later request retries
    // a refresh that cannot succeed. A 429 or a backend blip says nothing
    // about the token, so those fall through and the session is left alone.
    if (refreshResponse.status === 401 || refreshResponse.status === 403) {
      // Path must match what the cookies were set under ("/"), or the browser
      // scopes the deletion to the current page's directory.
      const response = NextResponse.next();
      response.cookies.delete({ name: "refresh_token", path: "/" });
      response.cookies.delete({ name: "access_token", path: "/" });
      return response;
    }

    if (!refreshResponse.ok) {
      return NextResponse.next();
    }

    const setCookies = refreshResponse.headers.getSetCookie();

    // Also apply the refreshed values to the *current* request's cookie
    // header, not just the response — otherwise this request still carries
    // the stale/missing access_token onward to the rewrite-proxied backend
    // call and to server-side isAuthenticated() checks, bouncing the user
    // to login despite the refresh having just succeeded.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set(
      "cookie",
      mergeCookieHeader(requestHeaders.get("cookie"), setCookies),
    );

    const response = NextResponse.next({
      request: { headers: requestHeaders },
    });
    for (const cookie of setCookies) {
      response.headers.append("Set-Cookie", cookie);
    }
    return response;
  } catch {
    return NextResponse.next();
  }
}

// Reloads the same page without the marker, now carrying the cookie. No
// expiry, so it lasts for the browser session.
function rememberIosApp(request: NextRequest): NextResponse {
  const url = request.nextUrl.clone();
  url.searchParams.delete(APP_SOURCE_PARAM);
  const response = NextResponse.redirect(url);
  response.cookies.set(IOS_APP_COOKIE, "1", {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
  });
  return response;
}

// The client's address goes along as the /api/backend rewrite already sends
// it. Without it the backend sees every refresh coming from this server, and
// its per-IP limit becomes one bucket for everybody.
function refreshHeaders(request: NextRequest): HeadersInit {
  const headers: Record<string, string> = {
    cookie: request.headers.get("cookie") ?? "",
  };
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    headers["x-forwarded-for"] = forwardedFor;
  }
  return headers;
}

function mergeCookieHeader(
  existingCookieHeader: string | null,
  setCookies: string[],
): string {
  const cookieJar = new Map<string, string>();

  for (const pair of (existingCookieHeader ?? "").split(";")) {
    const [name, ...rest] = pair.trim().split("=");
    if (name) {
      cookieJar.set(name, rest.join("="));
    }
  }

  for (const setCookie of setCookies) {
    const [name, ...rest] = setCookie.split(";")[0].trim().split("=");
    if (name) {
      cookieJar.set(name, rest.join("="));
    }
  }

  return Array.from(cookieJar, ([name, value]) => `${name}=${value}`).join(
    "; ",
  );
}
