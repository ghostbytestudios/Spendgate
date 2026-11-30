import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accessSync, constants, realpathSync } from 'node:fs';

/**
 * Retake the README pictures of the demo dashboard.
 *
 * Playwright and pngquant are installed into a temp directory on demand.
 * They are not workspace dependencies, so CI does not download them.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const screenshotDir = join(root, 'docs', 'screenshots');
export const MAX_PNG_BYTES = 400 * 1024;

/** @type {readonly { file: string, route: string, width: number, height: number, fit: boolean, heading: string }[]} */
export const shots = [
  {
    file: 'overview.png',
    route: '/',
    width: 1440,
    height: 900,
    fit: true,
    heading: 'Overview',
  },
  {
    file: 'queue.png',
    route: '/queue',
    width: 1440,
    height: 900,
    fit: true,
    heading: 'Queue',
  },
  {
    file: 'apps.png',
    route: '/apps',
    width: 1440,
    height: 900,
    fit: true,
    heading: 'Apps & Caps',
  },
  {
    file: 'log.png',
    route: '/log',
    width: 1440,
    height: 900,
    fit: true,
    heading: 'Audit log',
  },
  {
    // Under the 860px drawer breakpoint, and wide enough that "Menu" stays inside its button.
    file: 'overview-narrow.png',
    route: '/',
    width: 480,
    height: 932,
    fit: false,
    heading: 'Overview',
  },
];

const secretPattern = /sk-[A-Za-z0-9_-]{8,}|spndr_[A-Za-z0-9]{10,}|demo-csrf|AKIA[0-9A-Z]{16}/;

/**
 * @param {string} text
 */
export function assertDemoText(text) {
  if (secretPattern.test(text)) {
    throw new Error('Refusing to save a screenshot that shows a key or token.');
  }
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(realpathSync(entry)).href;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {Record<string, string | undefined>} [env]
 */
function run(command, args, cwd, env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env ?? process.env,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolveRun();
      else reject(new Error(`${command} ${args.join(' ')} exited ${code}`));
    });
  });
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
    server.on('error', reject);
  });
}

/**
 * @param {string} url
 */
async function waitForHttp(url) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The dev server is not listening yet.
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function toolDir() {
  const dir = join(tmpdir(), 'spndr-screenshot-tools');
  const playwrightPkg = join(dir, 'node_modules', 'playwright', 'package.json');
  try {
    await access(playwrightPkg);
    return dir;
  } catch {
    // Install on first use.
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true }));
  const env = { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' };
  await run('pnpm', ['add', 'playwright'], dir, env);
  try {
    await run('pnpm', ['add', 'pngquant-bin'], dir, env);
  } catch {
    // System pngquant is enough when the optional package cannot be installed.
  }
  return dir;
}

/**
 * @param {string} dir
 */
/**
 * @param {unknown} required
 */
function resolvePngquant(required) {
  const candidate =
    required && typeof required === 'object' && 'default' in required ? required.default : required;
  if (typeof candidate === 'string') {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // The package's postinstall did not leave a usable binary.
    }
  }
  return 'pngquant';
}

/**
 * @param {string} dir
 */
async function loadTools(dir) {
  const require = createRequire(join(dir, 'package.json'));
  const playwright = require('playwright');
  let pngquant = 'pngquant';
  try {
    pngquant = resolvePngquant(require('pngquant-bin'));
  } catch {
    pngquant = 'pngquant';
  }
  return { playwright, pngquant };
}

/**
 * @param {{ launch: (options: { channel: string, args?: string[] }) => Promise<unknown> }} chromium
 */
async function launchBrowser(chromium) {
  const sandboxed = typeof process.getuid === 'function' && process.getuid() !== 0;
  const args = sandboxed ? [] : ['--no-sandbox', '--disable-setuid-sandbox'];
  return chromium.launch({ channel: 'chrome', args });
}

/**
 * @param {string} pngquant
 * @param {string} file
 */
async function optimizePng(pngquant, file) {
  const before = await stat(file);
  if (before.size <= MAX_PNG_BYTES) return;
  const scratch = await mkdtemp(join(tmpdir(), 'spndr-png-'));
  const temp = join(scratch, 'out.png');
  const qualities = ['75-95', '60-85', '45-70'];
  let last = before.size;
  for (const quality of qualities) {
    const result = await new Promise((resolveCode) => {
      const child = spawn(
        pngquant,
        ['--quality', quality, '--speed', '1', '--force', '--output', temp, file],
        { stdio: 'ignore' },
      );
      child.on('error', () => resolveCode(127));
      child.on('exit', (code) => resolveCode(code ?? 1));
    });
    if (result !== 0) continue;
    const next = await stat(temp);
    last = next.size;
    if (next.size <= MAX_PNG_BYTES) {
      const bytes = await readFile(temp);
      await writeFile(file, bytes);
      await rm(scratch, { recursive: true, force: true });
      return;
    }
  }
  await rm(scratch, { recursive: true, force: true });
  throw new Error(
    `${file} is ${last} bytes after pngquant. The README budget is ${MAX_PNG_BYTES} bytes.`,
  );
}

const contentHeight = `(() => {
  const main = document.querySelector('main');
  const bottom = main ? main.getBoundingClientRect().bottom : 0;
  return Math.ceil(Math.max(document.documentElement.scrollHeight, bottom));
})()`;

/**
 * @param {{ evaluate: (expression: string) => Promise<number>, viewportSize: () => { width: number, height: number } | null, setViewportSize: (size: { width: number, height: number }) => Promise<void> }} page
 * @param {{ fit: boolean, height: number }} shot
 */
async function fitViewport(page, shot) {
  if (!shot.fit) return;
  const needed = await page.evaluate(contentHeight);
  const height = Math.max(shot.height, Math.min(needed, 1400));
  const size = page.viewportSize();
  if (!size || height === size.height) return;
  await page.setViewportSize({ width: size.width, height });
}

/**
 * @param {any} page
 * @param {string} origin
 * @param {(typeof shots)[number]} shot
 */
async function capture(page, origin, shot) {
  const path = shot.route === '/' ? '/' : shot.route;
  await page.goto(`${origin}${path}`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { level: 1, name: shot.heading }).waitFor();
  await page.locator('.status-pill', { hasText: 'Demo' }).waitFor();
  if (shot.file.startsWith('overview')) await page.getByRole('meter').first().waitFor();
  if (shot.width <= 860) {
    const overflow = await page.evaluate(`(() => {
      const bar = document.querySelector('.topbar');
      return [...bar.querySelectorAll('button, h1, .status-pill')].some((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return text.width > 0 && (text.right > box.right + 1 || text.left < box.left - 1);
      });
    })()`);
    if (overflow) {
      throw new Error(`${shot.file} clips the top bar. Use a wider narrow viewport.`);
    }
  }
  await page.evaluate('document.fonts.ready');
  await fitViewport(page, shot);
  const text = await page.locator('body').innerText();
  assertDemoText(text);
  if (!text.includes('Demo')) throw new Error(`${shot.file} did not render demo mode.`);
  const file = join(screenshotDir, shot.file);
  await page.screenshot({
    path: file,
    type: 'png',
    animations: 'disabled',
    caret: 'hide',
    fullPage: false,
  });
  return file;
}

async function main() {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}/ui`;
  const vite = spawn(
    'pnpm',
    ['exec', 'vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: join(root, 'packages', 'web'),
      env: { ...process.env, VITE_SPNDR_DEMO: 'true', BROWSER: 'none' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let viteLog = '';
  vite.stdout.on('data', (chunk) => {
    viteLog += String(chunk);
  });
  vite.stderr.on('data', (chunk) => {
    viteLog += String(chunk);
  });

  let browser;
  try {
    await waitForHttp(`${origin}/`);
    const tools = await loadTools(await toolDir());
    browser = await launchBrowser(tools.playwright.chromium);
    await mkdir(screenshotDir, { recursive: true });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
      locale: 'en-US',
    });
    await addScreenshotStyle(context);

    for (const shot of shots) {
      if (shot.width !== 1440) continue;
      const page = await context.newPage();
      const file = await capture(page, origin, shot);
      await optimizePng(tools.pngquant, file);
      const size = await stat(file);
      console.log(`${shot.file} ${size.size} bytes`);
      await page.close();
    }
    await context.close();

    const narrow = shots.find((shot) => shot.file === 'overview-narrow.png');
    if (!narrow) throw new Error('Missing narrow screenshot.');
    const phone = await browser.newContext({
      viewport: { width: narrow.width, height: narrow.height },
      deviceScaleFactor: 2,
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      timezoneId: 'UTC',
      locale: 'en-US',
      isMobile: true,
      hasTouch: true,
    });
    await addScreenshotStyle(phone);
    const page = await phone.newPage();
    const file = await capture(page, origin, narrow);
    await optimizePng(tools.pngquant, file);
    const size = await stat(file);
    console.log(`${narrow.file} ${size.size} bytes`);
    await phone.close();
  } catch (error) {
    if (viteLog.trim()) console.error(viteLog);
    throw error;
  } finally {
    if (browser) await browser.close();
    try {
      vite.kill('SIGTERM');
    } catch {
      // The dev server already exited.
    }
  }
}

/**
 * @param {{ addInitScript: (source: string) => Promise<void> }} context
 */
async function addScreenshotStyle(context) {
  await context.addInitScript(
    `document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '::-webkit-scrollbar{width:0;height:0}';
      document.head.append(style);
    });`,
  );
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
