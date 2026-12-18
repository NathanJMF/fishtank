#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const targetDir = process.argv[2];
if (!targetDir) {
  console.error('Usage: node scripts/upload-release-assets.mjs <dir>');
  process.exit(1);
}

const serverUrl = (process.env.FORGEJO_SERVER_URL || process.env.GITHUB_SERVER_URL || '').replace(/\/+$/, '');
const repo = process.env.FORGEJO_REPOSITORY || process.env.GITHUB_REPOSITORY || '';
const tag = process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME || '';
const token = process.env.FORGEJO_TOKEN || process.env.GITHUB_TOKEN || '';

if (!serverUrl || !repo || !tag || !token) {
  console.error('Missing required env vars: FORGEJO_SERVER_URL, FORGEJO_REPOSITORY, RELEASE_TAG, FORGEJO_TOKEN');
  process.exit(1);
}

const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
const apiBase = `${serverUrl}/api/v1/repos/${repo}`;
const safeToken = token.replace(/[\r\n]/g, '');
const escapedToken = safeToken.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const curlAuthConfig = `header = "Authorization: token ${escapedToken}"\n`;

function runCurl(args) {
  const fullArgs = [
    '--silent',
    '--show-error',
    '--retry',
    '3',
    '--retry-delay',
    '2',
    '--config',
    '-',
    '-H',
    'Accept: application/json',
    ...args,
    '-w',
    '\n%{http_code}',
  ];
  const stdout = execFileSync(curlBin, fullArgs, {
    encoding: 'utf8',
    input: curlAuthConfig,
    maxBuffer: 16 * 1024 * 1024,
  });
  const lastNewline = stdout.lastIndexOf('\n');
  const body = lastNewline >= 0 ? stdout.slice(0, lastNewline).trim() : '';
  const status = Number(lastNewline >= 0 ? stdout.slice(lastNewline + 1).trim() : stdout.trim());
  return { status, body };
}

function curlJson(method, url, extraArgs = []) {
  const { status, body } = runCurl(['-X', method, ...extraArgs, url]);
  if (status < 200 || status >= 300) {
    throw new Error(`${method} ${url} failed with HTTP ${status}: ${body}`);
  }
  return body ? JSON.parse(body) : null;
}

const release = curlJson('GET', `${apiBase}/releases/tags/${encodeURIComponent(tag)}`);
const releaseId = release.id;
console.log(`Target Forgejo release: tag=${tag} id=${releaseId}`);

const existingAssets = curlJson('GET', `${apiBase}/releases/${releaseId}/assets`) || [];

const entries = fs
  .readdirSync(targetDir, { withFileTypes: true })
  .filter((d) => d.isFile())
  .map((d) => {
    const filePath = path.resolve(targetDir, d.name);
    return { name: d.name, filePath, size: fs.statSync(filePath).size };
  })
  .sort((a, b) => a.size - b.size || a.name.localeCompare(b.name));

if (entries.length === 0) {
  throw new Error(`No files found in ${targetDir}`);
}

for (const { name, filePath, size } of entries) {
  const existing = existingAssets.find((a) => a.name === name);
  if (existing) {
    console.log(`Deleting existing asset ${name} (id=${existing.id})...`);
    const del = runCurl(['-X', 'DELETE', `${apiBase}/releases/${releaseId}/assets/${existing.id}`]);
    if (del.status !== 204 && del.status !== 200 && del.status !== 404) {
      throw new Error(`DELETE asset ${name} failed with HTTP ${del.status}: ${del.body}`);
    }
  }

  console.log(`Uploading ${name} (${size} bytes)...`);
  const uploadUrl = `${apiBase}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
  const up = runCurl([
    '-X',
    'POST',
    '-F',
    `attachment=@${filePath}`,
    uploadUrl,
  ]);
  if (up.status < 200 || up.status >= 300) {
    throw new Error(`Upload ${name} (${size} bytes) failed with HTTP ${up.status}: ${up.body}`);
  }
  console.log(`Uploaded ${name} (${size} bytes) -> HTTP ${up.status}`);
}
