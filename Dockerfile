# fd-mcp-gateway — single-process image（Node 22 LTS，零原生模块）。
# 存储唯一外设是 PostgreSQL：运行期把 FD_GATEWAY_PG_URL 指到目标库即可（schema
# mcp_gateway 由 openStore 启动时幂等建，镜像不带数据、不带卷）。
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    FD_GATEWAY_HOST=0.0.0.0 \
    FD_GATEWAY_PORT=7391
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
RUN chown -R node:node /app
USER node
EXPOSE 7391
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.FD_GATEWAY_PORT||7391)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/cli.mjs", "serve"]