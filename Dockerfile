FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000

WORKDIR /app

# 先只拷贝依赖清单，利用镜像层缓存避免每次改代码都重装依赖
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY slides.js ./
COPY public ./public

# 本地文件权限可能是 600，COPY 会原样带进镜像，导致非 root 的 node 用户读不到
RUN chmod -R a+rX /app

# node 镜像自带非 root 用户，避免容器内以 root 运行
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
