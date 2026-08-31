# 抖音视频解析下载

一个最小可用的抖音公开视频解析项目。用户粘贴抖音分享口令或视频链接，服务端解析视频信息并提供下载代理。

## 使用

```bash
npm install
npm run dev
```

打开 `http://localhost:3000`。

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

响应：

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

## 说明

- 仅处理公开可访问的视频链接，不绕过登录、付费、隐私或权限限制。
- 抖音接口和反爬策略可能变化，生产环境建议接入稳定的解析服务或补充 Cookie、签名、限流和缓存。
- 请确保下载和使用视频内容符合平台规则、版权要求和当地法律。
