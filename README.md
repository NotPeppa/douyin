# 抖音视频解析下载

一个最小可用的抖音公开视频 / 图文作品解析项目。粘贴抖音分享口令或链接，服务端解析视频或图集信息并提供下载代理。

支持两类作品：

- **视频**：返回无水印播放地址与下载代理，走纯 HTTP，不需要浏览器。
- **图文 / 动态图片**（`/share/slides/`、`/note/`）：返回每张原图，以及每张"动图"对应的 mp4（抖音的动图在 CDN 上就是独立 mp4，不是 GIF）。这一支用 headless Chrome 取页面数据。

不需要登录，不需要填 Cookie，不需要做任何配置。

## 使用

```bash
npm install
npm run dev
```

打开 `http://localhost:3000`。运行环境：Node.js 22+，并且本机要有 Chrome / Chromium（可用 `CHROME_PATH` 指定）。

## 为什么图文必须用浏览器

抖音按 TLS/JA3 指纹做拦截。实测在**同一个 IP、同一时刻**请求同一个作品页：

| 客户端 | 结果 |
|---|---|
| 真 Chrome（headless） | 约 960KB，含完整数据 ✓ |
| curl | 2,397 字节，海外骨架页 ✗ |
| curl-impersonate（chrome124，业界最强的指纹伪造） | 1,358 字节 ✗ |
| node fetch | 2,397 字节 ✗ |

连指纹伪造都过不去，所以这一支用 headless Chrome。但**不需要 Cookie、不需要预热、不需要虚拟屏**——headless 打开作品页就能拿到数据。

另一个坑：抖音的 note 页首屏响应只有约 2.4KB 骨架，数据是页面里的 JS 再去请求后填进 DOM 的，所以要等 DOM 里出现 `aweme` 数据再取 `outerHTML`，不能直接抓首屏响应体。也不要等 `.dySwiperSlide` 之类的元素——无头环境下数据不会渲染成那些 DOM。

## Docker 部署

`docker-compose.yml` 直接使用 GHCR 上的预构建镜像（linux/amd64 与 linux/arm64）：

```bash
docker compose up -d
```

- 端口可通过环境变量调整，例如 `PORT=8080 docker compose up -d`。
- 镜像版本可用 `TAG` 指定，例如 `TAG=1.2.3 docker compose up -d`，默认 `latest`。
- `pull_policy: always`，更新已运行的服务用 `docker compose pull && docker compose up -d`。

或直接使用 Docker：

```bash
docker run -d --name douyin-video-parser -p 3000:3000 ghcr.io/notpeppa/douyin:latest
```

本地构建：

```bash
docker build -t douyin-video-parser .
docker run -d --name douyin-video-parser -p 3000:3000 douyin-video-parser
```

- 镜像约 593 MB（内置 `chrome-headless-shell`，压缩后传输约 206 MB）。
- 容器内以非 root 用户 `node` 运行，并内置 `HEALTHCHECK`。
- 服务未内置鉴权，公网部署时请在前面加反向代理并自行处理访问控制与限流。

### 镜像构建

`main` 分支和 `v*` 标签会由 GitHub Actions 自动构建并推送到 GHCR。标签规则：`latest`（默认分支）、`main`、`sha-<短提交号>`，打 tag `v1.2.3` 时额外生成 `1.2.3` 和 `1.2`。

## API

### `POST /api/parse`

请求：

```json
{
  "url": "https://v.douyin.com/xxxx/"
}
```

视频作品的响应：

```json
{
  "id": "视频 ID",
  "title": "标题",
  "author": "作者",
  "cover": "封面地址",
  "duration": 10000,
  "pageUrl": "解析后的页面地址",
  "playUrl": "播放地址",
  "downloadUrl": "/api/download?...",
  "rawDownloadUrl": "原始视频地址"
}
```

图文作品的响应（`type` 为 `slides`）：

```json
{
  "type": "slides",
  "id": "作品 ID",
  "title": "标题",
  "pageUrl": "解析后的页面地址",
  "total": 6,
  "motionCount": 4,
  "images": [
    {
      "index": 1,
      "kind": "motion",
      "duration": 2917,
      "image": "https://p3-pc-sign.douyinpic.com/...",
      "video": "https://v5-dy-ov-experiment.zjcdn.com/...",
      "imageDownload": "/api/download?url=...&ext=webp",
      "videoDownload": "/api/download?url=...&ext=mp4",
      "videoPreview": "/api/preview?url=..."
    }
  ]
}
```

`kind` 为 `motion` 表示这张是动态图片，`video` 就是它在 CDN 上的动图 mp4；`static` 表示纯静态图片。

### `GET /api/diagnose`

排查用。返回浏览器路径、页面 DOM 字节数、是否含 payload、解析出几张图。图片解析失败时先看这里。

### `GET /api/download`

下载代理，参数 `url`、`filename`、`ext`，返回 `attachment`，图片和视频共用。

**安全**：只代理服务端自己解析出来的地址。抖音的媒体 CDN 域名会变（`douyinvod`、`zjcdn`、`byteimg`…），所以不用域名白名单，改成"解析时登记、下载时校验"，登记表一小时后过期。

### `GET /api/preview`

同一套代理但不带 `attachment`，用于在页面里直接播放动图。CDN 会校验 `referer`，前端直连原始地址会黑屏。

## 请求频率

抖音对请求密度敏感，密集请求会导致返回空壳。服务端做了两层保护：

- **结果缓存**：同一作品 5 分钟内重复解析直接返回，不碰抖音。
- **全局节流**：两次真实请求至少间隔 3 秒，串行排队。

正常使用不会触发；如果要批量解析，请留足间隔。

## 说明

- 仅处理公开可访问的作品。私密、仅好友可见的作品拿不到。
- 请求必须带**桌面端** User-Agent。实测同一份数据换成 iPhone UA 会被拒绝（响应仅 133 字节）。
- 联动浏览器的启动参数可用 `CHROME_FLAGS` 追加，容器里默认带 `--no-sandbox`。
- 抖音接口和反爬策略可能变化，生产环境建议接入稳定的解析服务或补充限流和缓存。
- 请确保下载和使用内容符合平台规则、版权要求和当地法律。
