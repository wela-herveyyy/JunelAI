import { createHash, randomBytes, randomUUID } from "node:crypto";
import axios from "axios";
import express, { type Request, type Response } from "express";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const threeAssetRoot = resolve(packageRoot, "node_modules/three/build");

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
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
  }

  private clientLabel(pending: Pending): string {
    const name = pending.client.client_name || "An MCP client";
    const origin = new URL(pending.params.redirectUri).origin;
    return `${escapeHtml(name)} (${escapeHtml(origin)})`;
  }

  private authStyles(): string {
    return `<style>
:root{color-scheme:dark;font-family:Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#090b10;color:#f6f7fb}*{box-sizing:border-box}body{min-height:100vh;margin:0;overflow:hidden;background:radial-gradient(circle at 18% 20%,#182742 0,transparent 28%),linear-gradient(135deg,#090b10,#101523 58%,#08090d)}#auth-orb{position:fixed;inset:0;width:100%;height:100%;opacity:.78}.shell{position:relative;z-index:1;width:min(1080px,calc(100% - 48px));min-height:100vh;margin:auto;display:grid;grid-template-columns:1fr 440px;align-items:center;gap:64px}.brand{display:flex;align-items:center;gap:12px;color:#cad5ea;font-size:14px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}.mark{display:grid;width:44px;height:44px;place-items:center;border:1px solid rgba(255,255,255,.18);border-radius:14px;background:linear-gradient(145deg,rgba(112,154,255,.25),rgba(255,255,255,.06));box-shadow:0 14px 40px rgba(74,116,220,.16);font-size:20px}.card{padding:38px;border:1px solid rgba(208,220,255,.13);border-radius:28px;background:rgba(13,16,26,.84);backdrop-filter:blur(24px);box-shadow:0 32px 100px rgba(0,0,0,.42)}.eyebrow{margin:0 0 8px;color:#91afff;font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase}.card h1{margin:0 0 12px;font-size:38px;line-height:1.05;letter-spacing:-.04em}.intro{margin:0 0 22px;color:#abb5c9;font-size:14px;line-height:1.65}.intro strong{color:#e8ecf6}.muted{margin-top:-12px}form{display:grid;gap:15px;margin-top:18px}label{display:grid;gap:8px;color:#dfe5f2;font-size:13px;font-weight:700}input{width:100%;border:1px solid rgba(210,220,247,.14);border-radius:12px;outline:none;padding:13px 14px;background:rgba(255,255,255,.055);color:#fff;font:inherit;transition:.18s}input:focus{border-color:#7998ef;box-shadow:0 0 0 4px rgba(101,138,233,.12);background:rgba(255,255,255,.075)}input::placeholder{color:#737e94}button{height:50px;margin-top:4px;border:0;border-radius:12px;display:flex;align-items:center;justify-content:center;gap:10px;background:linear-gradient(135deg,#789cff,#5d72de);color:white;font:700 15px Inter,ui-sans-serif,sans-serif;cursor:pointer;box-shadow:0 14px 38px rgba(83,112,211,.25);transition:.18s}button:hover{transform:translateY(-1px);filter:brightness(1.06)}button b{font-size:18px}.secondary{background:rgba(255,255,255,.06);box-shadow:none;border:1px solid rgba(255,255,255,.1)}[role="alert"]{margin:10px 0;padding:11px 12px;border:1px solid rgba(255,133,133,.22);border-radius:10px;background:rgba(255,92,92,.08);color:#ffb6b6;font-size:13px}.privacy{margin:18px 0 0;color:#7f8aa1;font-size:11px;line-height:1.55}
@media(max-width:820px){body{overflow:auto}.shell{width:min(440px,calc(100% - 32px));grid-template-columns:1fr;align-content:start;gap:24px;padding:28px 0}.brand{height:44px}.card{padding:28px;border-radius:22px}.card h1{font-size:32px}}
@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}button{transition:none}}
</style>`;
  }

  private loginForm(res: Response, state: string, pending: Pending, error = ""): void {
    this.headers(res);
    const message = error ? `<p role="alert">${escapeHtml(error)}</p>` : "";
    res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in to ERPNext</title>${this.authStyles()}</head><body>
<canvas id="auth-orb" aria-hidden="true"></canvas><main class="shell"><section class="brand"><span class="mark">J</span><span>JunelAI secure access</span></section><section class="card">
<p class="eyebrow">ERPNext authentication</p><h1>Welcome back</h1><p class="intro">${this.clientLabel(pending)} is requesting access to <strong>${escapeHtml(this.baseUrl)}</strong>.</p>${message}
<form method="post" action="/oauth/frappe/login"><input type="hidden" name="request" value="${escapeHtml(state)}">
<label><span>Username or email</span><input name="usr" autocomplete="username" required maxlength="255" placeholder="you@company.com"></label>
<label><span>Password</span><input name="pwd" type="password" autocomplete="current-password" required maxlength="4096" placeholder="Enter your password"></label>
<button type="submit"><span>Continue securely</span><b aria-hidden="true">→</b></button></form>
<p class="privacy">Credentials and OTP codes are transmitted directly to ERPNext over HTTPS. JunelAI does not store your password or ERPNext SID.</p></section></main><script src="/oauth/frappe/assets/oauth-login.js" defer></script></body></html>`);
  }

  private otpForm(res: Response, state: string, pending: Pending, prompt: string, error = ""): void {
    this.headers(res);
    const message = error ? `<p role="alert">${escapeHtml(error)}</p>` : "";
    res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Verify ERPNext sign-in</title>${this.authStyles()}</head><body>
<canvas id="auth-orb" aria-hidden="true"></canvas><main class="shell"><section class="brand"><span class="mark">J</span><span>JunelAI secure access</span></section><section class="card">
<p class="eyebrow">Two-step verification</p><h1>Check your identity</h1><p class="intro">${escapeHtml(prompt || "Enter the verification code requested by ERPNext.")}</p><p class="intro muted">Connecting ${this.clientLabel(pending)} to <strong>${escapeHtml(this.baseUrl)}</strong>.</p>${message}
<form method="post" action="/oauth/frappe/login"><input type="hidden" name="request" value="${escapeHtml(state)}"><input type="hidden" name="step" value="otp">
<label><span>Verification code</span><input name="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{4,10}" required maxlength="10" placeholder="123456"></label>
<button type="submit"><span>Verify securely</span><b aria-hidden="true">→</b></button></form>
<form method="post" action="/oauth/frappe/login"><input type="hidden" name="request" value="${escapeHtml(state)}"><input type="hidden" name="step" value="restart"><button class="secondary" type="submit">Start over</button></form>
<p class="privacy">Never share this code with anyone except your configured ERPNext verification flow.</p></section></main><script src="/oauth/frappe/assets/oauth-login.js" defer></script></body></html>`);
  }

  private authorizationExpired(res: Response): void {
    this.headers(res);
    res.status(410).type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization expired</title>${this.authStyles()}</head><body>
<canvas id="auth-orb" aria-hidden="true"></canvas><main class="shell"><section class="brand"><span class="mark">J</span><span>JunelAI secure access</span></section><section class="card">
<p class="eyebrow">Session interrupted</p><h1>Authorization expired</h1><p class="intro">The secure sign-in window has expired or is no longer valid. Return to ChatGPT, Gemini, or your MCP client and restart the connection.</p>
<button class="secondary" type="button" data-close-window>Close this window</button></section></main><script src="/oauth/frappe/assets/oauth-login.js" defer></script></body></html>`);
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
    const pending: Pending = { client, params, cookie, started: false, expires: Date.now() + 30 * 60_000 };
    this.pending.set(hash(state), pending);
    res.cookie(`junel_oauth_${state}`, cookie, {
      httpOnly: true, secure: this.issuer.protocol === "https:", sameSite: "lax",
      path: "/oauth/frappe/login", maxAge: 1_800,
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
      this.authorizationExpired(res);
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
    router.use("/oauth/frappe/assets/three", express.static(resolve(packageRoot, "node_modules/three/build")));
    router.use("/oauth/frappe/assets", express.static(resolve(packageRoot, "public")));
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
