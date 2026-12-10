import { createHash, randomBytes, randomUUID } from "node:crypto";
import axios from "axios";
import express, { type Request, type Response } from "express";
import { createOAuthMetadata, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Logger } from "../utils/logger.js";

type FrappeCredential = {
  accessToken: string;
  refreshToken: string;
  expires: number;
  user: string;
  verified: boolean;
  refreshing?: Promise<void>;
};
type Pending = { client: OAuthClientInformationFull; params: AuthorizationParams; verifier: string; cookie: string; started: boolean; expires: number };
type Grant = {
  clientId: string;
  redirectUri: string;
  resource: string;
  challenge: string;
  scopes: string[];
  credential: FrappeCredential;
  expires: number;
};
type Token = { clientId: string; resource: string; scopes: string[]; credential: FrappeCredential; family: string; expires: number };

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
    super(invalid ? "Frappe authorization expired; reconnect and sign in again" : "Frappe authorization is temporarily unavailable");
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
  private readonly callback: string;

  constructor(
    publicUrl: string,
    baseUrl: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly logger: Logger
  ) {
    if (!baseUrl || !clientId) throw new Error("Set MCP_OAUTH_ERPNEXT_URL and MCP_FRAPPE_CLIENT_ID for Frappe OAuth");
    const resource = safeUrl(publicUrl, "MCP_OAUTH_PUBLIC_URL");
    const school = safeUrl(baseUrl, "MCP_OAUTH_ERPNEXT_URL");
    this.resource = resource.href.replace(/\/$/, "");
    this.issuer = new URL(resource.origin);
    this.baseUrl = school.href.replace(/\/$/, "");
    this.callback = new URL("/oauth/frappe/callback", this.issuer).href;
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

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.clean();
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) ||
        (params.resource && params.resource.href.replace(/\/$/, "") !== this.resource)) {
      throw new InvalidRequestError("Invalid authorization request");
    }
    if (this.pending.size >= 10000) throw new InvalidRequestError("Too many pending requests");
    const state = random();
    const verifier = random();
    const cookie = random();
    this.pending.set(hash(state), { client, params, verifier, cookie, started: false, expires: Date.now() + 10 * 60_000 });
    res.cookie(`mcp_oauth_${state}`, cookie, {
      httpOnly: true, secure: this.issuer.protocol === "https:", sameSite: "lax",
      path: "/oauth/frappe/start", maxAge: 600_000,
    });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("html").send(`<!doctype html><html><head><title>Connect to Frappe</title></head><body>
<h1>Connect to Frappe</h1><p>${escapeHtml(client.client_name || "An MCP client")} (${escapeHtml(new URL(params.redirectUri).origin)}) is requesting access to ${escapeHtml(this.baseUrl)}.</p>
<p>Frappe will ask you to sign in and approve access using your account.</p>
<form method="post" action="/oauth/frappe/start"><input type="hidden" name="request" value="${state}"><button type="submit">Continue to Frappe</button></form></body></html>`);
  }

  private startFrappe(req: Request, res: Response): void {
    this.clean();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const state = typeof req.body?.request === "string" ? req.body.request : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) { res.status(403).send("Invalid authorization request."); return; }
    const pending = this.pending.get(hash(state));
    const cookie = req.headers.cookie?.split(";").map((v) => v.trim()).find((v) => v.startsWith(`mcp_oauth_${state}=`))?.split("=")[1];
    if (!pending || pending.started || cookie !== pending.cookie) {
      res.status(403).send("Authorization request expired or already used.");
      return;
    }
    pending.started = true;
    res.clearCookie(`mcp_oauth_${state}`, { path: "/oauth/frappe/start" });
    const url = new URL(`${this.baseUrl}/api/method/frappe.integrations.oauth2.authorize`);
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", this.callback);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "all");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", createHash("sha256").update(pending.verifier).digest("base64url"));
    url.searchParams.set("code_challenge_method", "S256");
    res.redirect(303, url.href);
  }

  private async requestToken(params: Record<string, string>, previousRefresh = ""): Promise<Omit<FrappeCredential, "user" | "verified">> {
    const form = new URLSearchParams({ ...params, client_id: this.clientId });
    if (this.clientSecret) form.set("client_secret", this.clientSecret);
    try {
      const response = await axios.post(`${this.baseUrl}/api/method/frappe.integrations.oauth2.get_token`, form, {
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        timeout: 10000, maxRedirects: 0,
      });
      const accessToken: unknown = response.data?.access_token;
      const refreshToken: unknown = response.data?.refresh_token || previousRefresh;
      const expiresIn = Number(response.data?.expires_in);
      if (typeof accessToken !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(accessToken) ||
          typeof refreshToken !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(refreshToken) ||
          !Number.isFinite(expiresIn) || expiresIn <= 0 ||
          String(response.data?.token_type).toLowerCase() !== "bearer") throw new FrappeOAuthError(false);
      return { accessToken, refreshToken, expires: Date.now() + expiresIn * 1000 };
    } catch (error) {
      if (error instanceof FrappeOAuthError) throw error;
      const rejected = axios.isAxiosError(error) && [400, 401, 403].includes(error.response?.status ?? 0);
      throw new FrappeOAuthError(rejected);
    }
  }

  private async identify(accessToken: string): Promise<string> {
    try {
      const response = await axios.get(`${this.baseUrl}/api/method/frappe.auth.get_logged_user`, {
        headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10000, maxRedirects: 0,
      });
      const user: unknown = response.data?.message;
      if (typeof user !== "string" || !user || user === "Guest") throw new FrappeOAuthError(true);
      return user;
    } catch (error) {
      if (error instanceof FrappeOAuthError) throw error;
      const rejected = axios.isAxiosError(error) && [401, 403].includes(error.response?.status ?? 0);
      throw new FrappeOAuthError(rejected);
    }
  }

  private async callbackHandler(req: Request, res: Response): Promise<void> {
    this.clean();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const state = typeof req.query.state === "string" ? req.query.state : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) { res.status(400).send("Invalid authorization response."); return; }
    const key = hash(state);
    const pending = this.pending.get(key);
    if (!pending || !pending.started) { res.status(400).send("Authorization request expired or already used."); return; }
    this.pending.delete(key);
    const redirect = new URL(pending.params.redirectUri);
    if (pending.params.state) redirect.searchParams.set("state", pending.params.state);
    redirect.searchParams.set("iss", this.issuer.href);
    if (typeof req.query.error === "string") {
      redirect.searchParams.set("error", "access_denied");
      res.redirect(303, redirect.href);
      return;
    }
    const upstreamCode = typeof req.query.code === "string" ? req.query.code : "";
    if (!upstreamCode || upstreamCode.length > 4096) { res.status(400).send("Invalid authorization response."); return; }
    try {
      const tokens = await this.requestToken({
        grant_type: "authorization_code", code: upstreamCode,
        redirect_uri: this.callback, code_verifier: pending.verifier,
      });
      const user = await this.identify(tokens.accessToken);
      const code = random();
      this.codes.set(hash(code), {
        clientId: pending.client.client_id, redirectUri: pending.params.redirectUri,
        resource: this.resource, challenge: pending.params.codeChallenge,
        scopes: pending.params.scopes || [], credential: { ...tokens, user, verified: true },
        expires: Date.now() + 5 * 60_000,
      });
      redirect.searchParams.set("code", code);
      res.redirect(303, redirect.href);
    } catch {
      this.logger.error("Frappe OAuth authorization failed");
      redirect.searchParams.set("error", "server_error");
      res.redirect(303, redirect.href);
    }
  }

  async getFrappeAccess(token: Token): Promise<string> {
    const credential = token.credential;
    if (credential.expires <= Date.now() + 30_000 || !credential.verified) {
      if (!credential.refreshing) {
        credential.refreshing = (async () => {
          if (credential.expires <= Date.now() + 30_000) {
            const refreshed = await this.requestToken({ grant_type: "refresh_token", refresh_token: credential.refreshToken }, credential.refreshToken);
            Object.assign(credential, refreshed, { verified: false });
          }
          const user = await this.identify(credential.accessToken);
          if (user !== credential.user) throw new FrappeOAuthError(true);
          credential.verified = true;
        })().finally(() => { credential.refreshing = undefined; });
      }
      await credential.refreshing;
    }
    return credential.accessToken;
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
        await this.getFrappeAccess(grant);
      } catch (error) {
        if (error instanceof FrappeOAuthError && error.invalid) {
          this.revokeFamily(grant.family);
          throw new InvalidGrantError("Frappe authorization expired; sign in again");
        }
        throw new ServerError("Frappe authorization is temporarily unavailable");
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
    const form = new URLSearchParams({ token: token.credential.accessToken, token_type_hint: "access_token", client_id: this.clientId });
    if (this.clientSecret) form.set("client_secret", this.clientSecret);
    try {
      await axios.post(`${this.baseUrl}/api/method/frappe.integrations.oauth2.revoke_token`, form, {
        headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000, maxRedirects: 0,
      });
    } catch {
      this.logger.error("Frappe OAuth token revocation failed");
      throw new ServerError("Frappe token revocation is temporarily unavailable");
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
    router.post("/oauth/frappe/start", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
      try {
        this.startFrappe(req, res);
      } catch {
        this.logger.error("Frappe OAuth authorization start failed");
        if (!res.headersSent) res.status(500).send("Authorization is temporarily unavailable.");
      }
    });
    router.get("/oauth/frappe/callback", (req, res) => {
      void this.callbackHandler(req, res).catch(() => {
        this.logger.error("Unexpected Frappe OAuth callback failure");
        if (!res.headersSent) res.status(500).send("Authorization is temporarily unavailable.");
      });
    });
    router.use(mcpAuthRouter({ provider: this, issuerUrl: this.issuer, resourceServerUrl: new URL(this.resource) }));
    return router;
  }
}
