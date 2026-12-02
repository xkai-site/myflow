// Child-process-only probe: intentionally never resolves the mocked HTTP operation.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BorderedLoader, ExtensionAPI, ExtensionCommandContext, RegisteredCommand, Theme } from '@earendil-works/pi-coding-agent';
import type { getKeybindings } from '@earendil-works/pi-tui';
import type { GeneratedImageEntryData } from '../src/types.ts';
import { resolveSdkUrl, siblingEntry } from './sdk.ts';

const sdk = resolveSdkUrl({ candidate: process.argv[2] });
const phase = process.argv[3];
assert.ok(['fetch', 'body'].includes(phase));
const { createJiti }: typeof import('jiti') = createRequire(sdk)('jiti');
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, alias: {
  '@earendil-works/pi-coding-agent': fileURLToPath(sdk),
  '@earendil-works/pi-ai': siblingEntry(sdk, '@earendil-works/pi-ai'),
  '@earendil-works/pi-tui': siblingEntry(sdk, '@earendil-works/pi-tui'),
} });
const dir = await mkdtemp(path.join(tmpdir(), 'image-permanent-hang-'));
process.env.PI_CODING_AGENT_DIR = dir;
const oldFetch = globalThis.fetch;
let calls = 0;
let entered = false;
let requestSignal: AbortSignal | null | undefined;
let loader: BorderedLoader | undefined;
let doneCount = 0;
let completed = false;
const notices: { text: string; type?: string }[] = [];
const entries: GeneratedImageEntryData[] = [];
const never = new Promise<never>(() => {});
globalThis.fetch = async (_url, request) => {
  calls++;
  requestSignal = request?.signal;
  if (phase === 'fetch') {
    entered = true;
    return never;
  }
  return new Response(new ReadableStream({
    pull() {
      entered = true;
      return never;
    },
  }, { highWaterMark: 0 }));
};

try {
  const { default: extension } = await jiti.import<{ default: (pi: ExtensionAPI) => Promise<void> }>('../extensions/index.ts');
  const { initTheme }: typeof import('@earendil-works/pi-coding-agent') = await import(sdk);
  initTheme('dark', false);
  const { theme }: { theme: Theme } = await import(new URL('./modes/interactive/theme/theme.js', sdk).href);
  const { getKeybindings: getHostKeybindings } = await jiti.import<typeof import('@earendil-works/pi-tui')>('@earendil-works/pi-tui');
  const token = `header.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'offline' } })).toString('base64url')}.signature`;
  let handler!: RegisteredCommand['handler'];
  const pi = {
    registerEntryRenderer() {},
    registerCommand(_name: string, command: RegisteredCommand) { handler = command.handler; },
    on() {},
    appendEntry(_type: string, data: GeneratedImageEntryData) { entries.push(data); },
  };
  const display = { terminal: { columns: 80 }, requestRender() {} };
  type LoaderFactory<T> = (tui: typeof display, theme: Theme, keys: ReturnType<typeof getKeybindings>, done: (value: T) => void) => BorderedLoader;
  const ctx = {
    mode: 'tui' as const,
    cwd: dir,
    isIdle: () => true,
    modelRegistry: {
      getProvider: (id: string) => id === 'openai-codex' ? { baseUrl: 'https://chatgpt.com/backend-api/codex' } : undefined,
      getProviderAuthStatus: () => ({ configured: true }),
      getProviderAuth: async () => ({ auth: { apiKey: token } }),
    },
    ui: {
      theme,
      notify: (text: string, type?: string) => { notices.push({ text, type }); },
      editor: async () => 'offline',
      select: async (_title: string, options: string[]) => options[0],
      custom: <T>(factory: LoaderFactory<T>) => new Promise<T>((resolve) => {
        loader = factory(display, theme, getHostKeybindings(), (value) => {
          doneCount++;
          assert.ok(loader);
          loader.dispose();
          resolve(value);
        });
      }),
    },
  };
  // The host supplies the real loader component; stub only the hooks that drive it here.
  const extensionApi = pi as unknown as ExtensionAPI;
  const commandContext = ctx as unknown as ExtensionCommandContext;
  await extension(extensionApi);
  const pending = handler('', commandContext);
  pending.then(() => { completed = true; }, (error: unknown) => assert.fail(String(error)));
  for (let i = 0; i < 2000 && !entered; i++) await new Promise(setImmediate);
  assert.equal(entered, true);
  assert.ok(loader);
  loader.handleInput('\x1b');
  for (let i = 0; i < 2000 && !notices.some(n => n.text.startsWith('已取消图片生成')); i++) await new Promise(setImmediate);
  assert.equal(doneCount, 1);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(completed, false);
  await extension(extensionApi); // An extension reload must retain the process-wide execution lock.
  for (let i = 0; i < 5; i++) {
    await handler('', commandContext);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const notice = notices.at(-1);
    assert.ok(notice);
    assert.match(notice.text, /底层操作尚未结束.*重启/);
    assert.match(notice.text, /reload.*不会解除/);
  }
  assert.equal(calls, 1);
  assert.equal(entries.length, 0);
  assert.equal(doneCount, 1);
  assert.equal(completed, false);
  assert.equal(notices.filter(n => n.type === 'error').length, 0);
  assert.deepEqual(await readdir(dir), []);
  console.log(`permanent-hang safety passed: ${phase}`);
} finally {
  globalThis.fetch = oldFetch;
  loader?.dispose();
  await rm(dir, { recursive: true, force: true });
}
// No process.exit(): disposed loaders and unresolved Promises must not keep Node alive.
