# 抖音视频解析下载

一个最小可用的抖音公开视频 / 图文作品解析项目。粘贴抖音分享口令或链接，服务端解析视频或图集信息并提供下载代理。

支持两类作品：

- **视频**：返回无水印播放地址与下载代理，走纯 HTTP，开箱即用。
- **图文 / 动态图片**（`/share/slides/`、`/note/`）：返回每张原图，以及每张"动图"对应的 mp4。这类作品的图片数据只存在于页面 SSR 的 React Server Components flight payload（`self.__pace_f.push([1,"7:[...]"])`）里，需要一份抖音 Cookie 才能让服务端渲染出完整数据。

服务端**不使用浏览器**，也不需要登录。图文解析要的 Cookie 由使用者在页面上填一次，之后一直复用。

## 使用

```bash
npm install
npm run dev
```

打开 `http://localhost:3000`。运行环境：Node.js 22+。

视频作品直接可用；图文作品第一次用之前，需要先填一份 Cookie（见下一节），填一次之后手机上也能直接用。

## 填 Cookie（图文作品需要）

### 为什么需要

抖音图文页的数据要带一份含 `__ac_signature` 的 Cookie 才会渲染出来，缺了就只返回约 72KB 的空壳页面。而这个签名由浏览器的风控 JS 计算、服务端从不下发（实测抓了所有响应，只有 `ttwid` 是服务端给的），所以只能由人提供一次。

**不需要登录**，三个匿名字段就够：

| 字段 | 说明 |
|---|---|
| `ttwid` | 设备标识，服务端下发，约 365 天 |
| `__ac_signature` | 风控签名，浏览器 JS 计算 |
| `__ac_nonce` | 配套随机串，服务端下发 |

### 怎么拿（手机也可以）

1. 手机上装一个抓包工具（Hermes、小黄鸟、Stream 等），按提示装好证书。
2. 打开抖音 App 随便刷一下，或者打开任意一个作品页。
3. 在抓包记录里点开任意一条 `douyin.com` 的请求，复制请求头里的整段 `Cookie`。
4. 打开本站页面，点「Cookie 设置」，粘贴进去，点「保存 Cookie」。

粘贴什么格式都行 —— 完整 Cookie 串、带引号的、甚至有别的字段都没关系，服务端会自动只挑出那三个必需字段，缺字段时会明确告诉你是哪个。

填好之后，以后在手机上直接粘贴链接解析即可，不用再碰 Cookie。

### 或者用环境变量

```bash
DOUYIN_COOKIE='ttwid=...; __ac_signature=...; __ac_nonce=...' npm start
```

设置了这个环境变量后，页面上的「Cookie 设置」不再生效（环境变量优先），面板会显示「来自环境变量」。

### Cookie 会过期

抖音没有公开有效期，实测至少几十分钟可用，上限未知。所以代码里不写死任何过期时间，一直用到失效为止 —— 失效时页面会提示「Cookie 已失效，请更新」，同时自动展开设置面板。

随时可以查当前状态：

```bash
curl -s localhost:3000/api/cookie
```

```json
{
  "configured": true,
  "source": "user",
  "savedAt": "2026-12-31T02:51:28.087Z",
  "lastOkAt": "2026-12-31T02:52:21.261Z",
  "ageMinutes": 1,
  "note": "Cookie 正在正常工作。"
}
```

`lastOkAt` 是最后一次成功解析的时间，据此判断还能不能用。

## Docker 部署

`docker-compose.yml` 直接使用 GHCR 上的预构建镜像（linux/amd64 与 linux/arm64），无需本地构建：

```bash
docker compose up -d
```

- 端口可通过环境变量调整，例如 `PORT=8080 docker compose up -d`（映射到宿主机 8080）。
- 镜像版本可用 `TAG` 指定，例如 `TAG=1.2.3 docker compose up -d`，默认 `latest`。
- `pull_policy: always`，每次 `up` 都会拉取最新镜像；更新已运行的服务用 `docker compose pull && docker compose up -d`。

或直接使用 Docker：

```bash
docker run -d --name douyin-video-parser -p 3000:3000 ghcr.io/notpeppa/douyin:latest
```

需要本地构建时：

```bash
docker build -t douyin-video-parser .
docker run -d --name douyin-video-parser -p 3000:3000 douyin-video-parser
```

- 镜像约 167 MB，不含浏览器。图文解析的 Cookie 直接在页面上填，或者用环境变量注入：

  ```bash
  docker run -d -p 3000:3000 -e DOUYIN_COOKIE='ttwid=...; __ac_signature=...; __ac_nonce=...' douyin-video-parser
  ```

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
      "image": "https://p3-pc-sign.douyinpic.com/...",
      "video": "https://v11-weba.douyinvod.com/...",
      "imageDownload": "/api/download?url=...&ext=webp",
      "videoDownload": "/api/download?url=...&ext=mp4",
      "videoPreview": "/api/preview?url=..."
    }
  ]
}
```

`kind` 为 `motion` 表示这张是动态图片，`video` 就是它在 CDN 上的动图 mp4；`static` 表示纯静态图片。

Cookie 相关的问题会返回 400 并带 `code`：

| code | 含义 |
|---|---|
| `COOKIE_MISSING` | 还没设置 Cookie |
| `COOKIE_INVALID` | Cookie 已失效，或没有权限看这个作品 |

### `GET /api/cookie`

返回当前 Cookie 状态，见上文「Cookie 会过期」。

### `POST /api/cookie`

保存一份 Cookie，请求体 `{ "cookie": "<随便粘贴的整段 Cookie>" }`。服务端会自动只保留 `ttwid`、`__ac_signature`、`__ac_nonce`，缺少必需字段时返回 400 并说明缺哪个。

### `GET /api/download`

下载代理，参数 `url`、`filename`、`ext`，返回 `attachment`，图片和视频共用。

### `GET /api/preview`

同一套代理但不带 `attachment`，用于在页面里直接播放动图。CDN 会校验 `referer`，前端直连原始地址会黑屏，所以统一走这里。

## 说明

- 仅处理公开可访问的作品。私密、仅好友可见的作品即使有 Cookie 也可能拿不到。
- Cookie 只保存在服务端的 `.douyin-cookie.json`（已加入 `.gitignore` 和 `.dockerignore`），不会外发。它不包含账号登录态，只是设备指纹。
- 请求必须带**桌面端** User-Agent。实测同一份 Cookie 换成 iPhone UA 会被直接拒绝（响应仅 133 字节），桌面 UA 则正常返回完整数据。
- 不要直接请求分享短链去拿数据：那一跳会刷新 `ttwid`，导致 Cookie 里的签名对不上又退回空壳。程序里是先取出 aweme_id 再直接请求 `https://www.douyin.com/note/{id}`。
- 抖音接口和反爬策略可能变化，生产环境建议接入稳定的解析服务或补充限流和缓存。
- 请确保下载和使用内容符合平台规则、版权要求和当地法律。
