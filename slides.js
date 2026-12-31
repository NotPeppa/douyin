// 图文 / 动态图片（slides）解析。
//
// 数据来自页面 SSR：带一份抖音 Cookie 请求 https://www.douyin.com/note/{id} 时，服务端
// 会把整个 aweme 对象塞进 React Server Components 的 flight payload
// （self.__pace_f.push([1,"7:[...]"])），完整的 images 数组就在里面。
//
// 为什么必须走浏览器：抖音按 TLS/JA3 指纹做拦截。实测同一 IP、同一时刻，
// 真 Chrome 能拿到约 960KB 的完整页面，而 curl、curl-impersonate（chrome124）、
// node fetch 全部只返回 2.4KB 的海外骨架页。指纹伪造过不去，所以用 headless Chrome。
//
// 但**不需要 Cookie、不需要预热、不需要 Xvfb**：
// headless 打开 note 页，服务端 SSR 的 HTML 里就已经有数据了。注意别去等
// .dySwiperSlide 之类的 DOM 元素——抖音在无头环境下不会把数据渲染成 DOM，
// 直接取原始响应体解析即可。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 结果缓存：同一作品短时间重复解析直接返回，减少对抖音的请求
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();
// 全局最小请求间隔：抖音限制请求频率，密集请求会被判成异常
const MIN_INTERVAL_MS = 3000;
// 页面响应等待上限
const PAGE_TIMEOUT_MS = 25_000;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/local/bin/chrome-headless-shell',
  '/opt/chrome-headless-shell-linux64/chrome-headless-shell',
  '/opt/chrome-headless-shell-linux-arm64/chrome-headless-shell',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── aweme_id ────────────────────────────────────────────────────────────────

function extractAwemeId(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.pathname.match(/\/(?:slides|note|video)\/(\d+)/)?.[1] ||
      parsed.searchParams.get('modal_id') ||
      parsed.searchParams.get('aweme_id') ||
      null
    );
  } catch {
    return String(url || '').match(/\/(\d{15,})/)?.[1] || null;
  }
}

// ── CDP ─────────────────────────────────────────────────────────────────────

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = rej;
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const slot = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? slot.rej(new Error(msg.error.message)) : slot.res(msg.result);
        return;
      }
      if (msg.method) this.handlers.forEach((h) => h(msg));
    };
  }

  send(method, params = {}) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(handler) {
    this.handlers.push(handler);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ── 浏览器进程 ──────────────────────────────────────────────────────────────

let chromeProcess = null;
let chromePort = 0;
let chromeProfile = null;
let idleTimer = null;

function findChrome() {
  const hit = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!hit) throw new Error('未找到 Chrome / chrome-headless-shell，可用 CHROME_PATH 指定');
  return hit;
}

function chromeFlags() {
  return String(process.env.CHROME_FLAGS || '')
    .split(/\s+/)
    .filter(Boolean);
}

async function ensureBrowser() {
  if (chromeProcess && chromeProcess.exitCode === null && chromePort) {
    const alive = await fetch(`http://127.0.0.1:${chromePort}/json/version`)
      .then((r) => r.ok)
      .catch(() => false);
    if (alive) return chromePort;
    stopBrowser();
  }

  chromePort = 9400 + Math.floor(Math.random() * 200);
  chromeProfile = mkdtempSync(path.join(tmpdir(), 'douyin-cdp-'));

  chromeProcess = spawn(
    findChrome(),
    [
      '--headless=new',
      `--remote-debugging-port=${chromePort}`,
      `--user-data-dir=${chromeProfile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--mute-audio',
      '--window-size=1280,900',
      // 容器里是非 root 用户，没有 sandbox 需要的权限
      ...chromeFlags(),
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  chromeProcess.on('exit', () => {
    chromeProcess = null;
  });

  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`http://127.0.0.1:${chromePort}/json/version`)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) return chromePort;
    await sleep(200);
  }

  stopBrowser();
  throw new Error('浏览器启动超时');
}

function stopBrowser() {
  if (chromeProcess) {
    try {
      chromeProcess.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    chromeProcess = null;
  }
  if (chromeProfile) {
    try {
      rmSync(chromeProfile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    chromeProfile = null;
  }
  chromePort = 0;
}

function scheduleIdleShutdown() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(stopBrowser, 120_000);
  idleTimer.unref?.();
}

async function withTab(fn) {
  const port = await ensureBrowser();
  const tab = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then(
    (r) => r.json(),
  );
  const cdp = new Cdp(tab.webSocketDebuggerUrl);

  try {
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    return await fn(cdp);
  } finally {
    cdp.close();
    fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`).catch(() => {});
    scheduleIdleShutdown();
  }
}

// ── 取页面 HTML ─────────────────────────────────────────────────────────────

// 抖音的 note 页首屏响应只有约 2.4KB 骨架，数据是页面里的 JS 再去请求、
// 然后填进 DOM 的。所以要等 DOM 里出现 aweme 数据再取 outerHTML，
// 不能直接抓首屏响应体。
async function fetchPageHtml(awemeId) {
  return withTab(async (cdp) => {
    await cdp.send('Page.navigate', { url: `https://www.douyin.com/note/${awemeId}` });

    // 轮询：DOM 体积够大且已含 aweme 数据
    let ready = false;
    for (let i = 0; i < 60; i++) {
      await sleep(400);
      const r = await cdp.send('Runtime.evaluate', {
        expression: `(function(){var h=document.documentElement.outerHTML;return h.length>100000 && h.indexOf('awemeId')>=0})()`,
        returnByValue: true,
      });
      if (r.result?.value) {
        ready = true;
        break;
      }
    }

    const html = await cdp.send('Runtime.evaluate', {
      expression: 'document.documentElement.outerHTML',
      returnByValue: true,
    });
    const value = html.result?.value || '';

    if (!ready && value.length < 100_000) {
      throw new Error(`页面没有加载出数据（${value.length} 字节），可能被限流，请稍后再试`);
    }

    return value;
  });
}

// ── 解析 ────────────────────────────────────────────────────────────────────

// 从 RSC flight payload 里抠出 images 数组。
// payload 是 self.__pace_f.push([1,"7:[...escaped json...]")，字符是 \\" 双层转义，
// 自己数括号会数错；这里先把转义收敛掉，再对每个 ']' 边界试解析
// —— 等价于 Python 的 json.JSONDecoder().raw_decode，第一个能整体解析的就是数组结尾。
function extractImagesFromPayload(html, awemeId) {
  const anchor = html.indexOf(`\\"awemeId\\":\\"${awemeId}\\"`);
  const from = anchor >= 0 ? anchor : 0;
  const start = html.indexOf('[', html.indexOf('\\"images\\":[', from));
  if (start < 0) return null;

  const chunk = html.slice(start, start + 120_000);
  const escaped = chunk
    .replace(/\\"/g, '"')
    .replace(/\\u0026/g, '&')
    .replace(/\\\\/g, '\\')
    .replace(/\$undefined/g, 'null');

  let tries = 0;
  for (let idx = escaped.indexOf(']'); idx > 0; idx = escaped.indexOf(']', idx + 1)) {
    if (++tries > 4000) return null;
    try {
      return JSON.parse(escaped.slice(0, idx + 1));
    } catch {
      /* 不是这个边界 */
    }
  }

  return null;
}

// 作者昵称在 aweme.detail.authorInfo.nickname 里（分享卡片上显示的那个名字）
function extractTitle(html, awemeId) {
  const anchor = html.indexOf(`\\"awemeId\\":\\"${awemeId}\\"`);
  if (anchor >= 0) {
    const seg = html.slice(anchor, anchor + 30_000);
    const m = seg.match(/\\"nickname\\":\\"((?:[^"\\]|\\.){0,80}?)\\"/);
    if (m) {
      try {
        const name = JSON.parse(`"${m[1]}"`);
        if (name) return name;
      } catch {
        /* 解码失败就用原文 */
      }
      if (m[1]) return m[1];
    }
  }
  return `douyin-${awemeId}`;
}

function normalizeImages(rawImages) {
  return rawImages
    .map((item, index) => {
      // 原图优先取无水印的 downloadUrlList，退而用 urlList
      const image = pickUrl(item.downloadUrlList) || pickUrl(item.urlList) || null;
      const video =
        item.video?.playAddr?.[0]?.src || item.video?.playAddr?.[0] || item.video?.playApi || null;

      return {
        index,
        image,
        video: video || null,
        kind: video ? 'motion' : 'static',
        width: item.width || null,
        height: item.height || null,
        duration: item.video?.duration || 0,
      };
    })
    .filter((item) => item.image || item.video);
}

function pickUrl(list) {
  if (!Array.isArray(list)) return null;
  return list.find((u) => typeof u === 'string' && u.includes('webp')) || list.find(Boolean) || null;
}

// ── 节流 ────────────────────────────────────────────────────────────────────

let lastRequestAt = 0;
let tail = Promise.resolve();

// 串行排队，保证两次真实请求之间至少间隔 MIN_INTERVAL_MS
function throttled(task) {
  const run = tail.then(async () => {
    const wait = MIN_INTERVAL_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    return task();
  });
  tail = run.then(
    () => {},
    () => {},
  );
  return run;
}

// ── 对外入口 ────────────────────────────────────────────────────────────────

// 返回 { pageUrl, title, images: [{ index, image, video, kind, duration }] }
export async function parseSlides(shareUrl) {
  const awemeId = extractAwemeId(shareUrl);
  if (!awemeId) throw new Error('没能从链接里识别出作品 ID');

  const cached = cache.get(awemeId);
  console.log(`[slides] ${awemeId} 缓存${cached && Date.now() - cached.at < CACHE_TTL_MS ? '命中' : '未命中'}`);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.value, cached: true };
  }

  const html = await throttled(() => fetchPageHtml(awemeId));

  const rawImages = extractImagesFromPayload(html, awemeId);
  if (!rawImages?.length) {
    throw new Error('没有解析出图片，可能是私密作品，或者请求过于频繁被限制，请稍后再试');
  }

  const result = {
    pageUrl: `https://www.douyin.com/note/${awemeId}`,
    title: extractTitle(html, awemeId),
    images: normalizeImages(rawImages),
  };

  if (!result.images.length) throw new Error('作品里没有可用的图片地址');

  cache.set(awemeId, { value: result, at: Date.now() });
  return result;
}

// 诊断：把每一步的原始结果暴露出来
export async function diagnoseSlides(awemeId = '7724024528196511721') {
  const steps = [];
  const started = Date.now();

  try {
    const html = await throttled(() => fetchPageHtml(awemeId));
    steps.push({
      name: 'note 页响应体',
      bytes: html.length,
      hasPayload: html.includes('\\"awemeId\\":'),
      hasImages: html.includes('\\"images\\":['),
      elapsedMs: Date.now() - started,
    });

    const rawImages = extractImagesFromPayload(html, awemeId);
    steps.push({
      name: '解析 images',
      count: rawImages?.length || 0,
      ok: Boolean(rawImages?.length),
    });

    return {
      ok: Boolean(rawImages?.length),
      browser: findChrome(),
      steps,
      verdict: rawImages?.length
        ? '一切正常。'
        : '页面拿到了但没解析出 images，可能是作品类型不同或被限流。',
    };
  } catch (error) {
    steps.push({ name: 'note 页响应体', error: error.message, elapsedMs: Date.now() - started });
    return { ok: false, browser: null, steps, verdict: `请求失败：${error.message}` };
  }
}

export function shutdownBrowser() {
  clearTimeout(idleTimer);
  stopBrowser();
}
