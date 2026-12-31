# 图文解析必须用真浏览器：抖音按 TLS/JA3 指纹拦截，curl、curl-impersonate、
# node fetch 在同样的 IP 和 Cookie 下都只能拿到 2.4KB 的海外骨架页，
# 只有真 Chrome 能拿到约 960KB 的完整页面。所以镜像内置 chrome-headless-shell
# （比完整 chromium 小一半，够 CDP 用）。
FROM node:22-bookworm-slim

ARG TARGETARCH
# 想固定版本就传 --build-arg CHROME_VERSION=x.y.z.w
ARG CHROME_VERSION=159.0.8154.112

ENV NODE_ENV=production \
    PORT=3000 \
    CHROME_PATH=/usr/local/bin/chrome-headless-shell \
    CHROME_FLAGS=--no-sandbox

WORKDIR /app

# 无头浏览器运行时需要的系统库
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      unzip \
      libnss3 \
      libatk1.0-0 \
      libatk-bridge2.0-0 \
      libcups2 \
      libdrm2 \
      libxkbcommon0 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxrandr2 \
      libgbm1 \
      libpango-1.0-0 \
      libasound2 \
      libatspi2.0-0 \
      libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# chrome-headless-shell 按架构自动选择
RUN set -e; \
    if [ "$TARGETARCH" = "arm64" ]; then ARCH=linux-arm64; else ARCH=linux64; fi; \
    curl -fsSL -o /tmp/shell.zip \
      "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/${ARCH}/chrome-headless-shell-${ARCH}.zip"; \
    unzip -q /tmp/shell.zip -d /opt; \
    rm /tmp/shell.zip; \
    chmod +x /opt/chrome-headless-shell-${ARCH}/chrome-headless-shell; \
    ln -sf /opt/chrome-headless-shell-${ARCH}/chrome-headless-shell /usr/local/bin/chrome-headless-shell; \
    chrome-headless-shell --version

# 先只拷贝依赖清单，利用镜像层缓存避免每次改代码都重装依赖
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY public ./public
COPY slides.js ./

# 本地文件权限可能是 600，COPY 会原样带进镜像，导致非 root 的 node 用户读不到
RUN chmod -R a+rX /app

# node 镜像自带非 root 用户，避免容器内以 root 运行
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
