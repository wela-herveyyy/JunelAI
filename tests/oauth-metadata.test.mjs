import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { once } from 'node:events';
import { FrappeOAuthProvider } from '../build/auth/oauth.js';

function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => server);
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

test('OAuth discovery and ERPNext password/OTP login issue JunelAI tokens', async () => {
  const erp = express();
  let sessionChecks = 0;
  erp.use(express.urlencoded({ extended: false }));
  erp.post('/api/method/login', (req, res) => {
    if (req.body.usr === 'test@example.com' && req.body.pwd === 'correct-password') {
      res.json({ tmp_id: 'pending-otp', verification: { prompt: 'Enter the code we sent.' } });
      return;
    }
    if (req.body.tmp_id === 'pending-otp' && req.body.otp === '123456') {
      res.setHeader('Set-Cookie', 'sid=0123456789abcdef0123456789abcdef; HttpOnly; Path=/');
      res.json({ message: 'Logged In' });
      return;
    }
    res.status(401).json({ message: 'Login failed' });
  });
  erp.get('/api/method/frappe.auth.get_logged_user', (req, res) => {
    sessionChecks += 1;
    res.json({ message: req.headers.cookie?.includes('sid=0123456789abcdef0123456789abcdef') ? 'test@example.com' : 'Guest' });
  });
  erp.get('/api/method/frappe.sessions.get_csrf_token', (_req, res) => {
    res.json({ message: 'csrf-token' });
  });
  const erpServer = await listen(erp);

  const app = express();
  const server = await listen(app);
  const erpOrigin = `http://127.0.0.1:${erpServer.address().port}`;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const resource = `${origin}/mcp`;
  const provider = new FrappeOAuthProvider(
    resource,
    erpOrigin,
    { error() {}, info() {}, warn() {}, debug() {} }
  );
  app.use(provider.router());

  try {
    const resourceRoot = await fetch(`${origin}/.well-known/oauth-protected-resource`);
    const resourcePath = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(resourceRoot.status, 200);
    assert.equal(resourcePath.status, 200);
    const rootMetadata = await resourceRoot.json();
    const pathMetadata = await resourcePath.json();
    assert.deepEqual(rootMetadata, pathMetadata);
    assert.equal(pathMetadata.resource, resource);
    assert.deepEqual(pathMetadata.authorization_servers, [origin + '/']);

    const authorizationRoot = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    const authorizationPath = await fetch(`${origin}/.well-known/oauth-authorization-server/mcp`);
    assert.equal(authorizationRoot.status, 200);
    assert.equal(authorizationPath.status, 200);
    assert.deepEqual(await authorizationRoot.json(), await authorizationPath.json());

    const registration = await fetch(`${origin}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'test client',
        redirect_uris: ['https://client.example/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(registration.status, 201);
    const client = await registration.json();

    const verifier = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorizationUrl = new URL(`${origin}/authorize`);
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('client_id', client.client_id);
    authorizationUrl.searchParams.set('redirect_uri', client.redirect_uris[0]);
    authorizationUrl.searchParams.set('code_challenge', challenge);
    authorizationUrl.searchParams.set('code_challenge_method', 'S256');
    authorizationUrl.searchParams.set('state', 'client-state');
    authorizationUrl.searchParams.set('resource', resource);

    const authorization = await fetch(authorizationUrl, { redirect: 'manual' });
    assert.equal(authorization.status, 200);
    const html = await authorization.text();
    const state = /name="junel-request" content="([^"]+)"/.exec(html)?.[1];
    const cookie = authorization.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(state);
    assert.ok(cookie);
    assert.match(html, /\/oauth\/frappe\/app\/assets\//);

    const credentials = await fetch(`${origin}/oauth/frappe/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request: state, usr: 'test@example.com', pwd: 'correct-password' }),
    });
    assert.equal(credentials.status, 200);
    const otpPage = await credentials.text();
    assert.match(otpPage, /name="junel-step" content="otp"/);
    assert.match(otpPage, /Enter the code we sent\./);

    const otp = await fetch(`${origin}/oauth/frappe/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request: state, step: 'otp', otp: '123456' }),
    });
    assert.equal(otp.status, 303);
    const callback = new URL(otp.headers.get('location'));
    assert.equal(callback.origin, 'https://client.example');
    assert.equal(callback.searchParams.get('state'), 'client-state');
    assert.ok(callback.searchParams.get('code'));
    assert.equal(callback.searchParams.has('sid'), false);

    const tokenResponse = await fetch(`${origin}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: callback.searchParams.get('code'),
        redirect_uri: client.redirect_uris[0],
        code_verifier: verifier,
        resource,
      }),
    });
    assert.equal(tokenResponse.status, 200);
    const tokens = await tokenResponse.json();
    assert.match(tokens.access_token, /^junel_/);
    assert.ok(tokens.refresh_token);
    assert.equal(JSON.stringify(tokens).includes('0123456789abcdef0123456789abcdef'), false);

    const session = await provider.getSession(provider.resolve(tokens.access_token));
    assert.equal(session.user, 'test@example.com');
    assert.equal(session.sid, '0123456789abcdef0123456789abcdef');
    await provider.getSession(provider.resolve(tokens.access_token));
    assert.equal(sessionChecks, 1);
  } finally {
    await close(server);
    await close(erpServer);
  }
});
