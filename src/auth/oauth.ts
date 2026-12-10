import { createHash, randomBytes, randomUUID } from "node:crypto";
import axios from "axios";
import express, { type Request, type Response } from "express";
import { createOAuthMetadata, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { validateSidSession, type ValidatedSidSession } from "./sid-session.js";
import type { Logger } from "../utils/logger.js";

type FrappeCredential = {
  sid: string;
  user: string;
  csrfToken: string;
  validation?: { session: ValidatedSidSession; validUntil: number };
};
type Pending = {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  cookie: string;
  otpTempId?: string;
  started: boolean;
  expires: number;
};
type Grant = {
  clientId: string;
  redirectUri: string;
  resource: string;
  challenge: string;
  scopes: string[];
  credential: FrappeCredential;
  expires: number;
};
type Token = {
  clientId: string;
  resource: string;
  scopes: string[];
  credential: FrappeCredential;
  family: string;
  expires: number;
};

const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!)
);

function safeUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error(`${label} must be an HTTPS URL (HTTP is allowed only on localhost)`);
  }
  return url;
}

export class FrappeOAuthError extends Error {
  constructor(readonly invalid: boolean) {
    super(invalid ? "ERPNext login failed or expired; sign in again" : "ERPNext authorization is temporarily unavailable");
  }
}

export class FrappeOAuthProvider implements OAuthServerProvider {
  private clients = new Map<string, OAuthClientInformationFull>();
  private pending = new Map<string, Pending>();
  private codes = new Map<string, Grant>();
  private access = new Map<string, Token>();
  private refresh = new Map<string, Token>();
  private refreshing = new Set<string>();
  readonly resource: string;
  readonly issuer: URL;
  readonly baseUrl: string;

  constructor(
    publicUrl: string,
    baseUrl: string,
    private readonly logger: Logger
  ) {
    if (!baseUrl) throw new Error("Set MCP_OAUTH_ERPNEXT_URL or X_ERPNEXT_URL for browser sign-in");
    const resource = safeUrl(publicUrl, "MCP_OAUTH_PUBLIC_URL");
    const erpnext = safeUrl(baseUrl, "MCP_OAUTH_ERPNEXT_URL");
    this.resource = resource.href.replace(/\/$/, "");
    this.issuer = new URL(resource.origin);
    this.baseUrl = erpnext.href.replace(/\/$/, "");
    setInterval(() => this.clean(), 60_000).unref();
  }

  clientsStore = {
    getClient: async (id: string): Promise<OAuthClientInformationFull | undefined> => this.clients.get(id),
    registerClient: async (client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">): Promise<OAuthClientInformationFull> => {
      if (client.token_endpoint_auth_method && !["none", "client_secret_post"].includes(client.token_endpoint_auth_method)) {
        throw new InvalidClientMetadataError("Unsupported token endpoint authentication method");
      }
      if (!client.redirect_uris.length || client.redirect_uris.length > 10 || client.redirect_uris.some((uri) => {
        try {
          const url = new URL(uri);
          return !!url.username || !!url.password || !!url.hash ||
            (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
        } catch { return true; }
      })) throw new InvalidClientMetadataError("Invalid redirect URI");
      if (this.clients.size >= 10000) throw new InvalidClientMetadataError("Client registration limit reached");
      const registered = { ...client, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
      this.clients.set(registered.client_id, registered);
      return registered;
    },
  };

  private clean(): void {
    const now = Date.now();
    for (const map of [this.pending, this.codes, this.access, this.refresh]) {
      for (const [key, value] of map) if (value.expires <= now) map.delete(key);
    }
  }

  private headers(res: Response): void {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
  }

  private clientLabel(pending: Pending): string {
    const name = pending.client.client_name || "An MCP client";
    const origin = new URL(pending.params.redirectUri).origin;
    return `${escapeHtml(name)} (${escapeHtml(origin)})`;
  }

  private loginForm(res: Response, state: string, pending: Pending, error = ""): void {
    this.headers(res);
    const message = error ? `<p role="alert">${escapeHtml(error)}</p>` : "";
    res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in to ERPNext</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:440px;margin:10vh auto;padding:24px;color:#202124}form{display:grid;gap:12px}label{display:grid;gap:4px}input,button{font:inherit;padding:10px}button{cursor:pointer}p{color:#555}</style></head><body>
<main><h1>Sign in to ERPNext</h1><p>${this.clientLabel(pending)} is requesting access to ${escapeHtml(this.baseUrl)}. Your password and any verification code are forwarded to ERPNext and are not stored by JunelAI.</p>${message}
<form method="post" action="/oauth/frappe/login"><input type="hidden" name="request" value="${escapeHtml(state)}">
<label>Username or email<input name="usr" autocomplete="username" required maxlength="255"></label>
<label>Password<input name="pwd" type="password" autocomplete="current-password" required maxlength="4096"></label>
<button type="submit">Continue</button></form></main></body></html>`);
  }

  private otpForm(res: Response, state: string, pending: Pending, prompt: string, error = ""): void {
    this.headers(res);
    const message = error ? `<p role="alert">${escapeHtml(error)}</p>` : "";
    res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Verify ERPNext sign-in</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:440px;margin:10vh auto;padding:24px;color:#202124}form{display:grid;gap:12px}label{display:grid;gap:4px}input,button{font:inherit;padding:10px}button{cursor:pointer}p{color:#555}</style></head><body>
<main><h1>Verify your ERPNext sign-in</h1><p>${escapeHtml(prompt || "Enter the verification code requested by ERPNext.")}</p><p>Connecting ${this.clientLabel(pending)} to ${escapeHtml(this.baseUrl)}.</p>${message}
<form method="post" action="/oauth/frappe/login"><input type="hidden" name="request" value="${escapeHtml(state)}"><input type="hidden" name="step" value="otp">
<label>Verification code<input name="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{4,10}" required maxlength="10"></label>
<button type="submit">Verify</button></form>
<form method="post" action="/oauth/frappe/login"><input type="hidden" name="request" value="${escapeHtml(state)}"><input type="hidden" name="step" value="restart"><button type="submit">Start over</button></form></main></body></html>`);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.clean();
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) ||
        (params.resource && params.resource.href.replace(/\/$/, "") !== this.resource)) {
      throw new InvalidRequestError("Invalid authorization request");
    }
    if (this.pending.size >= 10000) throw new InvalidRequestError("Too many pending requests");
    const state = random();
    const cookie = random();
    const pending: Pending = { client, params, cookie, started: false, expires: Date.now() + 10 * 60_000 };
    this.pending.set(hash(state), pending);
    res.cookie(`junel_oauth_${state}`, cookie, {
      httpOnly: true, secure: this.issuer.protocol === "https:", sameSite: "lax",
      path: "/oauth/frappe/login", maxAge: 600_000,
    });
    this.loginForm(res, state, pending);
  }

  private async frappeLogin(params: Record<string, string>) {
    try {
      return await axios.post(`${this.baseUrl}/api/method/login`, new URLSearchParams(params), {
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        timeout: 10000, maxRedirects: 0, validateStatus: () => true,
      });
    } catch {
      throw new FrappeOAuthError(false);
    }
  }

  private sidFromResponse(response: Awaited<ReturnType<typeof this.frappeLogin>>): string | undefined {
    const setCookie = response.headers["set-cookie"];
    const cookies = Array.isArray(setCookie) ? setCookie : typeof setCookie === "string" ? [setCookie] : [];
    const sidCookie = cookies.find((cookie) => /^sid=/i.test(cookie));
    const sid = sidCookie?.split(";", 1)[0].slice(4);
    return sid && /^[A-Za-z0-9%._-]{16,256}$/.test(sid) ? sid : undefined;
  }

  private async finishLogin(
    state: string,
    pending: Pending,
    sid: string,
    res: Response
  ): Promise<void> {
    let session: ValidatedSidSession;
    try {
      session = await validateSidSession(this.baseUrl, sid);
    } catch {
      throw new FrappeOAuthError(true);
    }
    const code = random();
    this.codes.set(hash(code), {
      clientId: pending.client.client_id,
      redirectUri: pending.params.redirectUri,
      resource: this.resource,
      challenge: pending.params.codeChallenge,
      scopes: pending.params.scopes || [],
      credential: {
        sid: session.sid,
        user: session.user,
        csrfToken: session.csrfToken,
        validation: { session, validUntil: Date.now() + 30_000 },
      },
      expires: Date.now() + 5 * 60_000,
    });
    this.pending.delete(hash(state));
    res.clearCookie(`junel_oauth_${state}`, { path: "/oauth/frappe/login" });
    const redirect = new URL(pending.params.redirectUri);
    if (pending.params.state) redirect.searchParams.set("state", pending.params.state);
    redirect.searchParams.set("iss", this.issuer.href);
    redirect.searchParams.set("code", code);
    res.redirect(303, redirect.href);
  }

  private async loginHandler(req: Request, res: Response): Promise<void> {
    this.clean();
    this.headers(res);
    const state = typeof req.body?.request === "string" ? req.body.request : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) {
      res.status(403).send("Invalid authorization request.");
      return;
    }
    const key = hash(state);
    const pending = this.pending.get(key);
    const cookie = req.headers.cookie?.split(";").map((value) => value.trim())
      .find((value) => value.startsWith(`junel_oauth_${state}=`))?.split("=")[1];
    if (!pending || cookie !== pending.cookie) {
      res.status(403).send("Authorization request expired. Restart sign-in from your MCP client.");
      return;
    }
    if (pending.started) {
      res.status(409).send("Sign-in is already being processed.");
      return;
    }
    const step = typeof req.body?.step === "string" ? req.body.step : "";
    if (step === "restart") {
      pending.otpTempId = undefined;
      this.loginForm(res, state, pending);
      return;
    }
    const isOtp = step === "otp" && !!pending.otpTempId;
    const user = typeof req.body?.usr === "string" ? req.body.usr.trim() : "";
    const password = typeof req.body?.pwd === "string" ? req.body.pwd : "";
    const otp = typeof req.body?.otp === "string" ? req.body.otp : "";
    if ((!isOtp && (!user || user.length > 255 || !password || password.length > 4096)) ||
        (isOtp && !/^\d{4,10}$/.test(otp))) {
      if (isOtp) this.otpForm(res, state, pending, "", "Enter a valid verification code.");
      else this.loginForm(res, state, pending, "Enter your ERPNext username and password.");
      return;
    }

    pending.started = true;
    try {
      const params: Record<string, string> = isOtp
        ? { tmp_id: pending.otpTempId!, otp }
        : { usr: user, pwd: password };
      const response = await this.frappeLogin(params);
      if (response.status === 401 || response.status === 403 || response.status === 400) {
        pending.started = false;
        if (isOtp) {
          this.otpForm(res, state, pending, "", "The code was rejected or expired. Try again or start over.");
        } else {
          this.loginForm(res, state, pending, "ERPNext did not accept that sign-in. Check your username and password.");
        }
        return;
      }
      if (response.status >= 500) throw new FrappeOAuthError(false);

      const sid = this.sidFromResponse(response);
      if (sid) {
        await this.finishLogin(state, pending, sid, res);
        return;
      }

      const tempId = response.data?.tmp_id;
      if (!isOtp && typeof tempId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(tempId)) {
        pending.otpTempId = tempId;
        pending.started = false;
        const prompt = typeof response.data?.verification?.prompt === "string"
          ? response.data.verification.prompt
          : "ERPNext requires a verification code. Check your configured OTP method.";
        this.otpForm(res, state, pending, prompt);
        return;
      }

      throw new FrappeOAuthError(true);
    } catch (error) {
      pending.started = false;
      if (error instanceof FrappeOAuthError && error.invalid) {
        if (isOtp) this.otpForm(res, state, pending, "", "The sign-in could not be completed. Start over and try again.");
        else this.loginForm(res, state, pending, "ERPNext sign-in could not be completed.");
        return;
      }
      this.logger.error("ERPNext browser sign-in is temporarily unavailable");
      res.status(503).send("ERPNext sign-in is temporarily unavailable. Try again later.");
    }
  }

  async getSession(token: Token): Promise<ValidatedSidSession> {
    this.clean();
    if (token.expires <= Date.now()) throw new InvalidTokenError("Invalid or expired access token");
    const cached = token.credential.validation;
    if (cached && cached.validUntil > Date.now()) return cached.session;
    try {
      const session = await validateSidSession(this.baseUrl, token.credential.sid);
      if (session.user !== token.credential.user) {
        this.revokeFamily(token.family);
        throw new FrappeOAuthError(true);
      }
      token.credential.csrfToken = session.csrfToken;
      token.credential.validation = { session, validUntil: Date.now() + 30_000 };
      return session;
    } catch (error) {
      if (error instanceof FrappeOAuthError) throw error;
      const rejected = axios.isAxiosError(error) && [401, 403].includes(error.response?.status ?? 0);
      throw new FrappeOAuthError(rejected);
    }
  }

  private code(client: OAuthClientInformationFull, code: string): Grant {
    this.clean();
    const grant = this.codes.get(hash(code));
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
    return grant;
  }
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.code(client, code).challenge;
  }
  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const grant = this.code(client, code);
    if (redirectUri !== grant.redirectUri || (resource && resource.href.replace(/\/$/, "") !== grant.resource)) throw new InvalidGrantError("Invalid authorization grant");
    this.codes.delete(hash(code));
    return this.issue({ ...grant, family: randomUUID() });
  }
  async exchangeRefreshToken(client: OAuthClientInformationFull, token: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    this.clean();
    const key = hash(token);
    const grant = this.refresh.get(key);
    if (!grant || grant.clientId !== client.client_id ||
        (resource && resource.href.replace(/\/$/, "") !== grant.resource) ||
        (scopes && scopes.some((scope) => !grant.scopes.includes(scope))) ||
        this.refreshing.has(key)) throw new InvalidGrantError("Invalid refresh token");
    this.refreshing.add(key);
    try {
      try {
        await this.getSession(grant);
      } catch (error) {
        if (error instanceof FrappeOAuthError && error.invalid) {
          this.revokeFamily(grant.family);
          throw new InvalidGrantError("ERPNext session expired; sign in again");
        }
        throw new ServerError("ERPNext authorization is temporarily unavailable");
      }
      if (this.refresh.get(key) !== grant || grant.expires <= Date.now()) throw new InvalidGrantError("Invalid refresh token");
      this.refresh.delete(key);
      return this.issue({ ...grant, scopes: scopes || grant.scopes });
    } finally {
      this.refreshing.delete(key);
    }
  }
  private issue(grant: Pick<Token, "clientId" | "resource" | "scopes" | "credential" | "family">): OAuthTokens {
    const access = `junel_${random()}`;
    const refresh = random();
    this.access.set(hash(access), { ...grant, expires: Date.now() + 3600_000 });
    this.refresh.set(hash(refresh), { ...grant, expires: Date.now() + 8 * 3600_000 });
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope: grant.scopes.join(" ") };
  }
  resolve(token: string): Token {
    this.clean();
    const grant = this.access.get(hash(token));
    if (!grant) throw new InvalidTokenError("Invalid or expired access token");
    return grant;
  }
  async verifyAccessToken(token: string) {
    const grant = this.resolve(token);
    return { token, clientId: grant.clientId, scopes: grant.scopes, expiresAt: Math.floor(grant.expires / 1000), resource: new URL(grant.resource) };
  }
  private revokeFamily(family: string): void {
    for (const map of [this.access, this.refresh]) {
      for (const [id, related] of map) if (related.family === family) map.delete(id);
    }
  }
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = hash(request.token);
    const token = this.access.get(key) || this.refresh.get(key);
    if (!token || token.clientId !== client.client_id) return;
    this.revokeFamily(token.family);
    try {
      await axios.get(`${this.baseUrl}/api/method/logout`, {
        headers: { Cookie: `sid=${token.credential.sid}` },
        timeout: 10000, maxRedirects: 0,
      });
    } catch {
      this.logger.error("ERPNext session logout failed");
      throw new ServerError("ERPNext logout is temporarily unavailable");
    }
  }

  router() {
    const router = express.Router();
    const resourcePath = new URL(this.resource).pathname.replace(/\/$/, "");
    const metadataPaths = (name: string) => [
      `/.well-known/${name}`,
      ...(resourcePath ? [`/.well-known/${name}${resourcePath}`] : []),
    ];
    const authorizationMetadata = {
      ...createOAuthMetadata({ provider: this, issuerUrl: this.issuer }),
      authorization_response_iss_parameter_supported: true,
    };
    const protectedResourceMetadata = {
      resource: this.resource,
      authorization_servers: [this.issuer.href],
      bearer_methods_supported: ["header"],
    };
    router.get(metadataPaths("oauth-protected-resource"), (_req, res) => {
      res.json(protectedResourceMetadata);
    });
    router.get(metadataPaths("oauth-authorization-server"), (_req, res) => {
      res.json(authorizationMetadata);
    });
    router.use("/authorize", (_req, res, next) => {
      const original = res.redirect.bind(res);
      const issuer = this.issuer.href;
      function redirect(url: string): void;
      function redirect(status: number, url: string): void;
      function redirect(statusOrUrl: number | string, url?: string): void {
        const target = typeof statusOrUrl === "string" ? statusOrUrl : url;
        if (!target) throw new Error("Missing OAuth redirect URL");
        const destination = new URL(target);
        destination.searchParams.set("iss", issuer);
        original(typeof statusOrUrl === "number" ? statusOrUrl : 302, destination.href);
      }
      res.redirect = redirect;
      next();
    });
    router.post("/oauth/frappe/login", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
      void this.loginHandler(req, res).catch((error) => {
        this.logger.error("Unexpected ERPNext login flow failure");
        if (!res.headersSent) res.status(500).send("ERPNext sign-in is temporarily unavailable.");
      });
    });
    router.use(mcpAuthRouter({ provider: this, issuerUrl: this.issuer, resourceServerUrl: new URL(this.resource) }));
    return router;
  }
}
