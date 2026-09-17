# MeDo 雷达运行镜像。产物由编译阶段（ci.yml 的 build.command = sh build.sh）组装进 output/，
# 本 Dockerfile 只把 output/ 装进内网 Node 基础镜像（baidu-base/node:22 只有 node，没有 npm，正好不需要）。
# 本机验证：sh build.sh && docker build -t medo-radar:local .
FROM iregistry.baidu-int.com/baidu-base/node:22

ENV NODE_ENV=production
WORKDIR /app

COPY output/api/package.json ./package.json
COPY output/api/node_modules ./node_modules
COPY output/api/dist ./dist
COPY output/ddl ./ddl
COPY output/prompts ./prompts
COPY output/web ./web/dist

RUN addgroup -g 2000 radar && adduser -u 2000 -G radar -S -D -H radar
USER 2000
ENV PORT=8080 MEDO_RADAR_WEB_DIST=/app/web/dist MEDO_RADAR_DDL_DIR=/app/ddl MEDO_RADAR_PROMPT_DIR=/app/prompts
EXPOSE 8080
CMD ["node", "dist/main.js"]
