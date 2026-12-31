// 图文 / 动态图片（slides）解析。
//
// 走纯 HTTP，不使用浏览器。需要的只有一份抖音 Cookie，由使用者在页面上填写：
// 手机上用抓包工具（Hermes、小黄鸟等）打开一次抖音，从请求头里复制 Cookie 即可。
//
// 原理：带上有效 Cookie 请求 https://www.douyin.com/note/{id}，页面 SSR 会把整个
// aweme 对象塞进 React Server Components 的 flight payload
// （self.__pace_f.push([1,"7:[...]"])），里面就是完整的 images 数组 —— 每张的原图
// 和动图 mp4 都在，一次请求约 0.7 秒。
//
// 三个 cookie 字段缺一不可（都实测过，少任何一个都退回 72KB 空壳）：
//   ttwid            设备标识，服务端下发，约 365 天
//   __ac_signature   风控签名，由浏览器 JS 计算，服务端不下发，所以只能靠人工提供
//   __ac_nonce       配套随机串，服务端下发，声明 30 分钟但实测更宽松
//
// 注意：不要请求分享短链，那一跳会刷新 ttwid 导致签名对不上；先取出 aweme_id
// 再直接请求 note 页。
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COOKIE_FILE = path.join(__dirname, '.douyin-cookie.json');

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

const REQUIRED_KEYS = ['ttwid', '__ac_signature', '__ac_nonce'];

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

// ── Cookie ──────────────────────────────────────────────────────────────────

let cookieCache = { value: null, acquiredAt: 0, lastOkAt: 0, source: null };

// 接受用户随意粘贴的内容：完整 Cookie 请求头、带引号的串、甚至整段 JSON。
// 只认那三个字段，其余全部丢掉。
export function parseCookieInput(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('Cookie 不能为空');

  const found = {};
  for (const key of REQUIRED_KEYS) {
    const m = text.match(new RegExp(`(?:^|[;\\s"'])${key}=([^;\\s"']+)`));
    if (m) found[key] = m[1];
  }

  const missing = REQUIRED_KEYS.filter((k) => !found[k]);
  if (missing.length) {
    throw new Error(
      `Cookie 缺少必需字段：${missing.join('、')}。请从抓包工具里复制完整 Cookie（应包含 ttwid、__ac_signature、__ac_nonce 三项）`,
    );
  }

  return REQUIRED_KEYS.map((k) => `${k}=${found[k]}`).join('; ');
}

function loadCookie() {
  if (process.env.DOUYIN_COOKIE) return process.env.DOUYIN_COOKIE.trim();
  if (cookieCache.value) return cookieCache.value;

  try {
    const raw = JSON.parse(readFileSync(COOKIE_FILE, 'utf8'));
    if (raw.cookie) {
      cookieCache = {
        value: raw.cookie,
        acquiredAt: raw.acquiredAt || 0,
        lastOkAt: raw.lastOkAt || 0,
        source: 'file',
      };
      return raw.cookie;
    }
  } catch {
    /* 还没有保存过 Cookie */
  }

  return null;
}

function persistCookie() {
  if (!cookieCache.value) return;
  try {
    writeFileSync(
      COOKIE_FILE,
      JSON.stringify({
        cookie: cookieCache.value,
        acquiredAt: cookieCache.acquiredAt,
        lastOkAt: cookieCache.lastOkAt,
      }),
      { mode: 0o600 },
    );
  } catch {
    /* 写不了就算了，内存里还有 */
  }
}

// 由页面「Cookie 设置」提交入口调用
export function saveCookieFromUser(input) {
  const cookie = parseCookieInput(input);
  cookieCache = { value: cookie, acquiredAt: Date.now(), lastOkAt: 0, source: 'user' };

  const envLocked = Boolean(process.env.DOUYIN_COOKIE);
  persistCookie();

  return {
    cookie,
    envLocked,
    status: cookieStatus(),
  };
}

function markCookieOk() {
  if (!cookieCache.value) return;
  cookieCache.lastOkAt = Date.now();
  persistCookie();
}

function invalidateCookie() {
  cookieCache = { value: null, acquiredAt: 0, lastOkAt: 0, source: null };
  try {
    rmSync(COOKIE_FILE, { force: true });
  } catch {
    /* ignore */
  }
}

export function cookieStatus() {
  const fromEnv = Boolean(process.env.DOUYIN_COOKIE);
  const value = fromEnv ? process.env.DOUYIN_COOKIE.trim() : cookieCache.value;
  const now = Date.now();

  let note;
  if (!value) {
    note = '尚未设置 Cookie。请在页面「Cookie 设置」里粘贴，或设置环境变量 DOUYIN_COOKIE。';
  } else if (fromEnv) {
    note = 'Cookie 来自环境变量 DOUYIN_COOKIE，页面上的设置不会生效。';
  } else if (cookieCache.lastOkAt) {
    note = 'Cookie 正在正常工作。';
  } else {
    note = 'Cookie 已保存，还没成功解析过作品。';
  }

  return {
    configured: Boolean(value),
    source: fromEnv ? 'env' : cookieCache.value ? cookieCache.source || 'file' : 'none',
    envLocked: fromEnv,
    savedAt: cookieCache.acquiredAt ? new Date(cookieCache.acquiredAt).toISOString() : null,
    lastOkAt: cookieCache.lastOkAt ? new Date(cookieCache.lastOkAt).toISOString() : null,
    ageMinutes: cookieCache.acquiredAt ? Math.round((now - cookieCache.acquiredAt) / 60000) : null,
    note,
  };
}

// ── 解析 ────────────────────────────────────────────────────────────────────

async function fetchSlidesViaHttp(awemeId, cookie) {
  const res = await fetch(`https://www.douyin.com/note/${awemeId}`, {
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9',
      referer: 'https://www.douyin.com/',
      cookie,
    },
  });

  if (!res.ok) return null;

  const html = await res.text();
  const images = extractImagesFromPayload(html, awemeId);
  if (!images?.length) return null;

  return {
    meta: { title: extractTitle(html, awemeId), pageUrl: `https://www.douyin.com/note/${awemeId}` },
    images,
  };
}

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

// 纯 HTTP 拿到的是 RSC flight 流，没有 <title> 标签，
// 作者昵称在 aweme.detail.authorInfo.nickname 里（分享卡片上显示的那个名字）。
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

// ── 诊断 ────────────────────────────────────────────────────────────────────

// 排查"为什么 Cookie 明明有效却解析不了"：把每一步的原始响应大小暴露出来。
// 关键判据是 note 页的体积 —— 有数据约 1 MB，空壳约 72 KB。
export async function diagnoseSlides(awemeId = '7724024528196511721') {
  const steps = [];
  const cookie = loadCookie();

  const take = async (name, url, withCookie) => {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': DESKTOP_UA,
          accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: 'https://www.douyin.com/',
          ...(withCookie && cookie ? { cookie } : {}),
        },
      });
      const body = await res.text();
      const ip = body.match(/usercip=([\d.]+)/i)?.[1] || null;
      steps.push({
        name,
        status: res.status,
        bytes: body.length,
        elapsedMs: Date.now() - started,
        hasImages: body.includes('\\"images\\":['),
        seenIp: ip,
      });
    } catch (error) {
      steps.push({ name, error: error.message, elapsedMs: Date.now() - started });
    }
  };

  await take('douyin 首页', 'https://www.douyin.com/', false);
  await take('note 页（不带 Cookie）', `https://www.douyin.com/note/${awemeId}`, false);
  if (cookie) await take('note 页（带你的 Cookie）', `https://www.douyin.com/note/${awemeId}`, true);

  const withCookie = steps.find((s) => s.name.includes('带你的 Cookie'));
  let verdict;
  if (!cookie) {
    verdict = '还没有 Cookie，请先在「Cookie 设置」里粘贴一份。';
  } else if (!withCookie) {
    verdict = '带 Cookie 的请求没有执行。';
  } else if (withCookie.error) {
    verdict = `请求失败：${withCookie.error}。可能是容器无法访问 douyin.com（DNS / 网络 / 防火墙）。`;
  } else if (withCookie.hasImages) {
    verdict = '一切正常，这份 Cookie 可以解析。如果页面仍报错，请强刷页面后再试。';
  } else if (withCookie.bytes < 100_000) {
    verdict =
      '服务器返回的是空壳页面（约 72KB）。Cookie 没被采纳，最常见原因是抖音按出口 IP 做了限制 —— 机房 IP、境外 IP 更容易被拦。可以换一台机器验证对比。';
  } else {
    verdict = '响应体积异常，请把这份诊断结果发出来。';
  }

  return { ok: Boolean(withCookie?.hasImages), cookie: cookieStatus(), steps, verdict };
}

// ── 对外入口 ────────────────────────────────────────────────────────────────

// 返回 { pageUrl, title, images: [{ index, image, video, kind, duration }], via }
export async function parseSlides(shareUrl) {
  const awemeId = extractAwemeId(shareUrl);
  if (!awemeId) throw new Error('没能从链接里识别出作品 ID');

  const cookie = loadCookie();
  if (!cookie) {
    const err = new Error('还没有设置 Cookie。请点击页面上方的「Cookie 设置」，粘贴一份抖音 Cookie 后再解析。');
    err.code = 'COOKIE_MISSING';
    throw err;
  }

  const hit = await fetchSlidesViaHttp(awemeId, cookie).catch(() => null);
  if (hit) {
    markCookieOk();
    return { ...hit.meta, images: normalizeImages(hit.images), via: 'http' };
  }

  // 服务器返回空壳 → Cookie 失效或被风控。不要自动删除，
  // 让用户能看到状态并自己更新（无浏览器环境下删了也补不回来）。
  const err = new Error('Cookie 已失效或没有权限访问该作品。请在「Cookie 设置」里更新一份新的 Cookie。');
  err.code = 'COOKIE_INVALID';
  throw err;
}
