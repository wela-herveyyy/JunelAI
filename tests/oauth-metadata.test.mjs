import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { FrappeOAuthProvider } from '../build/auth/oauth.js';

test('OAuth discovery works at root and MCP-path metadata URLs', async () => {
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const provider = new FrappeOAuthProvider(
    `http://localhost:${port}/mcp`,
    'http://localhost:8000',
    'test-client',
    '',
    { error() {}, info() {}, warn() {}, debug() {} }
  );
  app.use(provider.router());

  try {
    const origin = `http://127.0.0.1:${port}`;
    const resourceRoot = await fetch(`${origin}/.well-known/oauth-protected-resource`);
    const resourcePath = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(resourceRoot.status, 200);
    assert.equal(resourcePath.status, 200);
    assert.deepEqual(await resourceRoot.json(), await resourcePath.json());

    const authorizationRoot = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    const authorizationPath = await fetch(`${origin}/.well-known/oauth-authorization-server/mcp`);
    assert.equal(authorizationRoot.status, 200);
    assert.equal(authorizationPath.status, 200);
    assert.deepEqual(await authorizationRoot.json(), await authorizationPath.json());
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});
