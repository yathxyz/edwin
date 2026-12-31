import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// A fresh Chromium and a private DevTools pipe, never a user browser or a debugging port.
export async function openChromium(t: TestContext, loopback: boolean, {
  headed = false, onEvent,
}: {
  headed?: boolean;
  onEvent?: (method: string, params: any) => void;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'edwin-chromium-'));
  const chrome = spawn(process.env.CHROMIUM || 'chromium', [
    ...(headed ? ['--ozone-platform=x11', '--force-device-scale-factor=1'] : ['--headless']),
    '--disable-gpu', '--disable-background-networking', '--disable-dev-shm-usage', '--no-first-run',
    '--no-proxy-server', `--host-resolver-rules=MAP * ~NOTFOUND${loopback ? ', EXCLUDE 127.0.0.1, EXCLUDE *.localhost' : ''}`,
    '--remote-debugging-pipe', '--window-size=1100,900',
    `--user-data-dir=${dir}/profile`, ...(process.env.NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: dir,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/nonexistent' } });
  const closed = once(chrome, 'close');
  const input = chrome.stdio[3] as Writable;
  let id = 0, buffer = '', stderr = '', failure: Error | undefined, sessionId: string | undefined;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  const exceptions: string[] = [], requests: string[] = [];
  function fail(error: Error) {
    failure = error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  }
  chrome.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  chrome.on('error', fail);
  chrome.on('close', code => fail(Error(`Chromium closed (${code}): ${stderr}`)));
  input.on('error', fail);
  (chrome.stdio[4] as Readable).setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const msg = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
      if (msg.method) onEvent?.(msg.method, msg.params);
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.reject(Error(msg.error.message)); else p.resolve(msg.result);
    }
  });
  t.after(async () => {
    chrome.kill();
    await closed.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  function call<T = any>(method: string, params = {}): Promise<T> {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  async function evaluate<T = any>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description || exceptionDetails?.text);
    return result.value;
  }
  async function until<T>(check: () => T | Promise<T>, description: string) {
    for (let i = 0; i < 100; i++) {
      const value = await check();
      if (value) return value;
      await delay(25);
    }
    assert.fail(`${description}; page errors: ${exceptions.join('\n')}`);
  }
  async function key(key: string, code: string, windowsVirtualKeyCode: number, modifiers = 0, text?: string) {
    const details = { key, code, windowsVirtualKeyCode, modifiers };
    await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...details, text });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', ...details });
  }
  async function point(selector: string, ratio = 0.5): Promise<{ x: number; y: number }> {
    const target = JSON.stringify(selector);
    const result = await evaluate(`(async () => {
      const el = document.querySelector(${target});
      el.scrollIntoView({block: 'nearest'});
      // Let the scrolling compositor catch up before injecting hardware input.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const r = el.getBoundingClientRect(), x = r.left + r.width * ${ratio}, y = r.top + r.height / 2;
      return { x, y, hit: el.contains(document.elementFromPoint(x, y)) };
    })()`);
    assert.ok(result.hit, `${selector} is not clickable at (${result.x}, ${result.y})`);
    return { x: result.x, y: result.y };
  }
  async function clickAt(coordinates: { x: number; y: number }) {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...coordinates, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...coordinates, button: 'left', clickCount: 1 });
  }
  async function click(selector: string) { await clickAt(await point(selector)); }
  async function tap(selector: string) {
    await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [await point(selector)] });
    await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  const { targetInfos } = await call('Target.getTargets');
  ({ sessionId } = await call('Target.attachToTarget', { targetId: targetInfos.find((info: { type: string }) => info.type === 'page').targetId, flatten: true }));
  await call('Runtime.enable');
  await call('Network.enable');
  if (!loopback) await call('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });
  await call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  return { dir, call, evaluate, until, key, point, clickAt, click, tap, exceptions, requests };
}
