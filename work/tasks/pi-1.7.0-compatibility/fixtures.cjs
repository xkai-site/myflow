// Run after the existing edit-fallback network guard. Never delegate to real fetch.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { appendFileSync, readFileSync } = fs;
const denied = globalThis.fetch;

// Fail even if a plugin tries to read a non-selected profile and catches the error.
const forbidden = new Set(JSON.parse(process.env.COMPAT_FORBIDDEN_PROFILE_FILES).map(normalize));
function normalize(file) {
  return path.resolve(file instanceof URL ? fileURLToPath(file) : file).toLowerCase();
}
for (const [module, methods] of [[fs, ['open', 'openSync', 'readFile', 'readFileSync']], [fs.promises, ['open', 'readFile']]]) {
  for (const name of methods) {
    const original = module[name];
    module[name] = function (file, ...args) {
      if ((typeof file === 'string' || file instanceof URL) && forbidden.has(normalize(file))) {
        appendFileSync(process.env.COMPAT_PROFILE_ATTEMPTS, `${name} ${file}\n`);
        assert.fail('Attempted to read a file from a non-selected profile');
      }
      return original.call(this, file, ...args);
    };
  }
}
syncBuiltinESMExports();
const jwt = (expires) => `header.${Buffer.from(JSON.stringify({ exp: expires, 'https://api.openai.com/auth': { chatgpt_account_id: 'offline-account' } })).toString('base64url')}.signature`;
const rotated = jwt(2100000000);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXhoAAAAASUVORK5CYII=', 'base64');
const task = (state) => Response.json({ output: { task_id: 'fixture-task', task_status: state, video_url: 'https://cdn.example.test/video.mp4' } });
const auth = (init) => new Headers(init?.headers).get('authorization');
async function fetchFixture(input, init) {
  const url = String(input);
  const method = init?.method ?? 'GET';
  appendFileSync(process.env.COMPAT_REQUESTS, `${method} ${url}\n`);
  if (url === 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation') {
    assert.equal(method, 'POST');
    assert.equal(auth(init), `Bearer image-${process.env.COMPAT_PROFILE}`);
    return Response.json({ output: { choices: [{ message: { content: [{ image: 'https://cdn.example.test/image.png' }] } }] } });
  }
  if (url === 'https://cdn.example.test/image.png') {
    assert.equal(auth(init), null);
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  }
  const video = `https://video-${process.env.COMPAT_PROFILE}.example.test/api/v1`;
  if (url === `${video}/services/aigc/video-generation/video-synthesis`) {
    assert.equal(method, 'POST');
    assert.equal(auth(init), `Bearer video-${process.env.COMPAT_PROFILE}`);
    return task('PENDING');
  }
  if (url === `${video}/tasks/fixture-task`) {
    assert.equal(method, 'GET');
    assert.equal(auth(init), `Bearer video-${process.env.COMPAT_PROFILE}`);
    return task('SUCCEEDED');
  }
  if (url === 'https://cdn.example.test/video.mp4') {
    assert.equal(auth(init), null);
    if (process.env.COMPAT_VIDEO_FAIL === '1') return new Response(null, { status: 503 });
    return new Response(Buffer.from('000000186674797069736f6d0000020069736f6d', 'hex'), { headers: { 'content-type': 'video/mp4' } });
  }
  if (url === 'https://notify-a.example.test/messages') {
    assert.equal(method, 'POST');
    assert.equal(auth(init), 'Bearer fixture-notify');
    appendFileSync(process.env.COMPAT_API_LOG, `${init.body}\n`);
    return new Response(null, { status: 202 });
  }
  if (url === 'https://auth.openai.com/oauth/token') {
    assert.equal(method, 'POST');
    assert.equal(JSON.parse(init.body).refresh_token, 'fixture-old-refresh');
    return Response.json({ access_token: rotated, refresh_token: 'fixture-rotated-refresh' });
  }
  if (url === 'https://chatgpt.com/backend-api/wham/usage') {
    assert.equal(auth(init), `Bearer ${rotated}`);
    assert.equal(new Headers(init.headers).get('chatgpt-account-id'), 'offline-account');
    const credential = JSON.parse(readFileSync(`${process.env.CODEX_HOME}/auth.json`, 'utf8'));
    assert.equal(credential.tokens.refresh_token, 'fixture-rotated-refresh');
    return process.env.COMPAT_USAGE_FAIL === '1' ? new Response(null, { status: 429 }) : Response.json({ plan_type: 'plus' });
  }
  return denied();
}

// The CLI installs Undici globals at startup. Keep this fixture as the only fetch implementation.
Object.defineProperty(globalThis, 'fetch', { configurable: true, get: () => fetchFixture, set() {} });
