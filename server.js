import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnoseSlides, parseSlides, shutdownBrowser } from './slides.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = process.env.PORT || 3000;

const browserHeaders = {
  'user-agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/parse', async (req, res) => {
  try {
    const input = String(req.body?.url || '').trim();
    const shareUrl = extractUrl(input);

    if (!shareUrl) {
      return res.status(400).json({ error: '请输入有效的抖音分享链接' });
    }

    const resolvedUrl = await resolveShareUrlCached(shareUrl);
    const awemeId = extractAwemeId(resolvedUrl) || extractAwemeId(shareUrl);

    if (isSlidesUrl(resolvedUrl) || isSlidesUrl(shareUrl)) {
      const slides = await parseSlides(resolvedUrl);
      return res.json(buildSlidesResponse(slides, awemeId));
    }

    if (!awemeId) {
      return res.status(422).json({
        error: '未能从分享链接中识别视频 ID，请确认链接是公开的抖音视频链接',
        resolvedUrl,
      });
    }

    const item = await fetchAwemeItem(awemeId, resolvedUrl);
    const video = normalizeItem(item, resolvedUrl);

    res.json(video);
  } catch (error) {
    console.error(error);
    res.status(error.code ? 400 : 500).json({
      error: error.message || '解析失败，请稍后重试',
      code: error.code || null,
    });
  }
});

// 排查用：看看请求抖音时到底拿到了什么
app.get('/api/diagnose', async (req, res) => {
  try {
    res.json(await diagnoseSlides(String(req.query.aweme_id || '7724024528196511721')));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/download', async (req, res) => {
  proxyMedia(req, res, true);
});

// 动图内联预览：静图/视频都通过它代理，避免 CDN 的 referer 校验导致页面黑屏
app.get('/api/preview', async (req, res) => {
  proxyMedia(req, res, false);
});

async function proxyMedia(req, res, asAttachment) {
  try {
    const target = String(req.query.url || '');
    const filename = sanitizeFilename(String(req.query.filename || 'douyin-video'));
    const ext = sanitizeExt(String(req.query.ext || 'mp4'));

    if (!isAllowedMediaUrl(target)) {
      return res.status(400).send('无效的媒体地址');
    }

    const upstream = await fetch(target, {
      headers: {
        ...browserHeaders,
        referer: 'https://www.douyin.com/',
      },
      redirect: 'follow',
    });

    if (!upstream.ok || !upstream.body) {
      return res.status(502).send('媒体拉取失败');
    }

    res.setHeader('content-type', upstream.headers.get('content-type') || defaultContentType(ext));
    if (asAttachment) {
      res.setHeader('content-disposition', buildContentDisposition(filename, ext));
    }

    const contentLength = upstream.headers.get('content-length');
    if (contentLength) {
      res.setHeader('content-length', contentLength);
    }

    for await (const chunk of upstream.body) {
      res.write(chunk);
    }
    res.end();
  } catch (error) {
    console.error(error);
    res.status(500).send('下载失败');
  }
}

app.listen(port, () => {
  console.log(`Douyin parser running at http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    shutdownBrowser();
    process.exit(0);
  });
}


function extractUrl(text) {
  const match = text.match(/https?:\/\/[^\s，。]+/i);
  if (!match) return null;

  try {
    const url = new URL(match[0]);
    if (!/(^|\.)douyin\.com$|(^|\.)iesdouyin\.com$/.test(url.hostname)) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

// 短链跳转每次要一个来回（约 2~4 秒），短时间重复解析同一个链接没必要再走一次
const resolveCache = new Map();
const RESOLVE_TTL_MS = 30 * 60 * 1000;

async function resolveShareUrlCached(url) {
  const hit = resolveCache.get(url);
  if (hit && Date.now() - hit.at < RESOLVE_TTL_MS) return hit.value;

  const value = await resolveShareUrl(url);
  if (resolveCache.size > 500) resolveCache.clear();
  resolveCache.set(url, { value, at: Date.now() });
  return value;
}

async function resolveShareUrl(url) {
  const response = await fetch(url, {
    headers: browserHeaders,
    redirect: 'follow',
  });

  if (!response.ok) {
    throw new Error(`分享链接访问失败：HTTP ${response.status}`);
  }

  return response.url || url;
}

function extractAwemeId(url) {
  try {
    const parsed = new URL(url);
    const candidates = [
      parsed.searchParams.get('modal_id'),
      parsed.searchParams.get('aweme_id'),
      parsed.pathname.match(/\/video\/(\d+)/)?.[1],
      parsed.pathname.match(/\/note\/(\d+)/)?.[1],
      parsed.pathname.match(/\/slides\/(\d+)/)?.[1],
    ];
    return candidates.find(Boolean) || null;
  } catch {
    return null;
  }
}

async function fetchAwemeItem(awemeId, referer) {
  const item = await fetchAwemeItemFromPage(awemeId, referer);
  if (item) return item;

  throw new Error(
    '无法获取视频详情：分享页未返回数据，可能被风控拦截，请稍后重试',
  );
}

// Douyin only embeds videoInfoRes into the share page HTML when the request
// carries a ttwid cookie. Pass 1 harvests one from Set-Cookie, pass 2 replays it.
async function fetchAwemeItemFromPage(awemeId, pageUrl) {
  const urls = [
    `https://www.iesdouyin.com/share/video/${awemeId}/?region=CN&mid=0`,
    `https://m.douyin.com/share/video/${awemeId}`,
    pageUrl,
    `https://www.douyin.com/share/video/${awemeId}`,
  ].filter(Boolean);

  let ttwid = null;

  for (let pass = 0; pass < 2; pass++) {
    for (const url of urls) {
      try {
        const headers = ttwid
          ? { ...browserHeaders, cookie: `ttwid=${ttwid}` }
          : browserHeaders;
        const response = await fetch(url, {
          headers,
          redirect: 'follow',
        });

        if (!response.ok) continue;

        ttwid = ttwid || readTtwidCookie(response);

        const html = await response.text();
        for (const state of extractStateObjects(html)) {
          const item = findAwemeItem(state, awemeId);
          if (item) return item;
        }
      } catch {
        continue;
      }
    }

    if (!ttwid) break;
  }

  return null;
}

function readTtwidCookie(response) {
  const raw =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);

  for (const header of raw) {
    const match = String(header).match(/(?:^|;\s*)ttwid=([^;]+)/);
    if (match) return match[1];
  }

  return null;
}

function extractStateObjects(html) {
  const objects = [];
  const renderData = html.match(/<script[^>]+id=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  const hydrationData = html.match(
    /<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i,
  )?.[1];
  const routerData = html.match(/<script>\s*window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/i)?.[1];

  for (const content of [renderData, hydrationData, routerData]) {
    if (!content) continue;

    const parsed = parseStateContent(content);
    if (parsed) objects.push(parsed);
  }

  return objects;
}

function parseStateContent(content) {
  const trimmed = content.trim();
  const candidates = [trimmed];

  try {
    candidates.push(decodeURIComponent(trimmed));
  } catch {
    // Some Douyin state scripts are plain JSON, others are URI encoded JSON.
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }

  return null;
}

function findAwemeItem(value, awemeId, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);

  if (String(value.aweme_id || value.awemeId || value.id || '') === awemeId && value.video) {
    return normalizeAwemeShape(value);
  }

  for (const child of Object.values(value)) {
    const item = findAwemeItem(child, awemeId, seen);
    if (item) return item;
  }

  return null;
}

function normalizeAwemeShape(item) {
  if (item.aweme_id) return item;

  return {
    ...item,
    aweme_id: item.awemeId || item.id,
    desc: item.desc || item.title,
  };
}

function normalizeItem(item, pageUrl) {
  const title = item.desc || item.preview_title || `douyin-${item.aweme_id}`;
  const author = item.author?.nickname || item.author_user_id || '';
  const cover = firstUrl(item.video?.cover?.url_list) || firstUrl(item.video?.origin_cover?.url_list);
  const playUrl = firstWatermarkFreeUrl(item.video?.play_addr?.url_list);
  const downloadUrl = firstWatermarkFreeUrl(item.video?.download_addr?.url_list) || playUrl;

  if (!playUrl && !downloadUrl) {
    throw new Error('视频详情中没有可用播放地址');
  }

  const mediaUrl = toWatermarkFreeUrl(downloadUrl || playUrl);
  rememberMedia(mediaUrl, playUrl, cover);

  return {
    id: item.aweme_id,
    title,
    author,
    cover,
    duration: item.video?.duration || 0,
    pageUrl,
    playUrl,
    downloadUrl: `/api/download?url=${encodeURIComponent(mediaUrl)}&filename=${encodeURIComponent(title)}`,
    rawDownloadUrl: mediaUrl,
  };
}

function isSlidesUrl(url) {
  return /\/(share\/)?(slides|note)\//.test(String(url || ''));
}

function buildSlidesResponse(slides, awemeId) {
  const baseName = slides.title || `douyin-${awemeId}`;
  const images = slides.images.map((item) => {
    const n = item.index + 1;
    const imageExt = guessImageExt(item.image);
    rememberMedia(item.image, item.video);
    return {
      index: n,
      kind: item.kind,
      duration: item.duration || 0,
      image: item.image,
      video: item.video,
      imageDownload: item.image ? downloadLink(item.image, `${baseName}-${n}`, imageExt) : null,
      videoDownload: item.video ? downloadLink(item.video, `${baseName}-${n}-动图`, 'mp4') : null,
      videoPreview: item.video ? previewLink(item.video) : null,
    };
  });

  return {
    type: 'slides',
    id: awemeId,
    title: baseName,
    pageUrl: slides.pageUrl,
    via: slides.via,
    total: images.length,
    motionCount: images.filter((i) => i.kind === 'motion').length,
    images,
  };
}

// 抖音的媒体 CDN 域名会变（douyinvod、zjcdn、byteimg…），枚举域名既容易漏又有 SSRF 风险。
// 改成"解析时登记、下载时校验"：只有我们自己解析出来的地址才允许被代理。
const ALLOWED_MEDIA_TTL_MS = 60 * 60 * 1000;
const allowedMedia = new Map();

function rememberMedia(...urls) {
  const expiresAt = Date.now() + ALLOWED_MEDIA_TTL_MS;
  for (const url of urls.flat()) {
    if (typeof url === 'string' && url.startsWith('https://')) allowedMedia.set(url, expiresAt);
  }
  // 顺手清理过期项，避免无限增长
  if (allowedMedia.size > 2000) {
    const now = Date.now();
    for (const [key, exp] of allowedMedia) if (exp < now) allowedMedia.delete(key);
  }
}

function downloadLink(url, filename, ext) {
  return `/api/download?url=${encodeURIComponent(url)}&filename=${encodeURIComponent(filename)}&ext=${ext}`;
}

function previewLink(url) {
  return `/api/preview?url=${encodeURIComponent(url)}`;
}

function guessImageExt(url) {
  return /\.jpe?g(\?|$)/i.test(String(url || '')) ? 'jpeg' : 'webp';
}

function sanitizeExt(value) {
  const ext = String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ['mp4', 'webp', 'jpeg', 'jpg', 'png', 'gif'].includes(ext) ? ext : 'mp4';
}

function defaultContentType(ext) {
  if (ext === 'webp') return 'image/webp';
  if (ext === 'jpeg' || ext === 'jpg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  return 'video/mp4';
}

function firstUrl(urls) {
  return Array.isArray(urls) ? urls.find(Boolean) : null;
}

function firstWatermarkFreeUrl(urls) {
  if (!Array.isArray(urls)) return null;
  return urls.find((url) => url && !/playwm/i.test(url)) || urls.find(Boolean) || null;
}

// The legacy play endpoint serves the same video without watermark.
function toWatermarkFreeUrl(url) {
  return url ? url.replace('/aweme/v1/playwm/', '/aweme/v1/play/') : url;
}

function isAllowedMediaUrl(value) {
  const expiresAt = allowedMedia.get(value);
  if (expiresAt && expiresAt > Date.now()) return true;
  if (expiresAt) allowedMedia.delete(value);
  return false;
}

function sanitizeFilename(value) {
  return value
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'douyin-video';
}

function buildContentDisposition(filename, ext = 'mp4') {
  const fallback = filename.replace(/[^\x20-\x7e]+/g, '').trim() || 'douyin-media';
  return `attachment; filename="${fallback}.${ext}"; filename*=UTF-8''${encodeRFC5987(`${filename}.${ext}`)}`;
}

function encodeRFC5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
