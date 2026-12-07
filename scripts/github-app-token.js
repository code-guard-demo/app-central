#!/usr/bin/env node
'use strict';

/**
 * Mints a short-lived GitHub App installation access token using Node built-in `crypto`
 * (RS256 JWT) so org workflows require no static PATs and `AUTO_MERGE` triggers downstream CD.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createAppJwt(appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000)) {
  if (!appId || !privateKeyPem) throw new Error('appId and privateKeyPem are required.');
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss: String(appId),
  }));
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64Url(signer.sign(privateKeyPem.replace(/\\n/g, '\n')));
  return `${signingInput}.${signature}`;
}

async function mintInstallationToken({ appId, privateKeyPem, repo, apiBase = 'https://api.github.com' }) {
  const jwt = createAppJwt(appId, privateKeyPem);
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const instRes = await fetch(`${apiBase}/repos/${repo}/installation`, { headers });
  if (!instRes.ok) throw new Error(`GET installation failed: ${instRes.status} ${await instRes.text()}`);
  const inst = await instRes.json();

  const tokRes = await fetch(`${apiBase}/app/installations/${inst.id}/access_tokens`, {
    method: 'POST',
    headers,
  });
  if (!tokRes.ok) throw new Error(`POST access_tokens failed: ${tokRes.status} ${await tokRes.text()}`);
  const tok = await tokRes.json();
  return { token: tok.token, expiresAt: tok.expires_at };
}

async function main() {
  const appId = process.env.CODE_GUARD_APP_ID;
  const privateKeyPem = process.env.CODE_GUARD_APP_PRIVATE_KEY;
  const repo = process.env.REPO;
  if (!appId || !privateKeyPem || !repo) {
    console.error('CODE_GUARD_APP_ID, CODE_GUARD_APP_PRIVATE_KEY, and REPO are required.');
    process.exit(2);
  }
  const { token, expiresAt } = await mintInstallationToken({ appId, privateKeyPem, repo });
  console.log(`::add-mask::${token}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `token=${token}\nexpires_at=${expiresAt}\n`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { base64Url, createAppJwt, mintInstallationToken };
