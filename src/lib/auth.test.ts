import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { NextApiRequest, NextApiResponse } from "next";
import NextAuth from "next-auth";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const ORIGIN = "https://ceremony.test";
let server: Server;

beforeAll(async () => {
  for (const key of [
    "BLOB_READ_WRITE_TOKEN",
    "KV_REST_API_URL",
    "KV_REST_API_TOKEN",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "NEXTAUTH_SECRET",
  ]) {
    vi.stubEnv(key, "test");
  }
  vi.stubEnv("NEXTAUTH_URL", ORIGIN);

  // Stands in for GitHub's token and user endpoints.
  server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      req.url === "/token"
        ? JSON.stringify({ access_token: "token", token_type: "bearer" })
        : JSON.stringify({ id: 42, login: "octocat", email: "o@example.com" }),
    );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
});

afterAll(() => {
  vi.unstubAllEnvs();
  server.close();
});

// Runs the real next-auth sign-in and callback, with the `iss` parameter GitHub
// adds to the callback URL.
async function signIn(iss: string) {
  const { authOptions } = await import("./auth");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const [github] = authOptions.providers;
  const options = {
    ...authOptions,
    secret: "test",
    logger: { error: () => {} },
    providers: [
      {
        ...github,
        options: {
          ...github.options,
          token: `${base}/token`,
          userinfo: { url: `${base}/user` },
        },
      },
    ],
  } as typeof authOptions;

  const cookies: Record<string, string> = {};
  const call = async (
    method: "GET" | "POST",
    path: string[],
    extra: { query?: object; body?: object } = {},
  ) => {
    let json: Record<string, string> = {};
    const headers: Record<string, string | string[]> = {};
    const res = {
      status: () => res,
      getHeader: (name: string) => headers[name],
      setHeader: (name: string, value: string | string[]) => {
        headers[name] = value;
      },
      send: (body: Record<string, string>) => {
        json = body;
      },
      end: () => {},
    };
    await NextAuth(
      {
        method,
        headers: {},
        cookies,
        query: { nextauth: path, ...extra.query },
        body: extra.body,
      } as unknown as NextApiRequest,
      res as unknown as NextApiResponse,
      options,
    );
    for (const line of [headers["Set-Cookie"] ?? []].flat()) {
      const [name, value] = line.split(";")[0].split("=");
      cookies[name] = decodeURIComponent(value);
    }
    return { redirect: String(headers.Location), json };
  };

  const { csrfToken } = (await call("GET", ["csrf"])).json;
  const start = await call("POST", ["signin", "github"], {
    body: { csrfToken },
  });
  const authorize = new URL(start.redirect);
  expect(authorize.origin).toBe("https://github.com");
  const state = authorize.searchParams.get("state");
  const { redirect } = await call("GET", ["callback", "github"], {
    query: { code: "code", state, iss },
  });
  return { redirect, cookies };
}

it("signs in when GitHub sends its issuer on the callback", async () => {
  const { redirect, cookies } = await signIn("https://github.com/login/oauth");
  expect(redirect).toBe(ORIGIN);
  expect(Object.keys(cookies).join()).toContain("session-token");
});

it("rejects a callback from another issuer", async () => {
  const { redirect, cookies } = await signIn("https://evil.example");
  expect(redirect).toContain("error=OAuthCallback");
  expect(Object.keys(cookies).join()).not.toContain("session-token");
});
