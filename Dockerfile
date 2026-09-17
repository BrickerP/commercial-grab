# MeDo 雷达：pnpm workspace 单镜像。构建阶段编译 shared / web / api，运行阶段只带 api 的生产依赖与网页构建产物。
FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@10.17.1 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
COPY apps ./apps
RUN pnpm --filter @medo-radar/shared run build \
    && pnpm --filter web run build \
    && pnpm --filter api run build \
    && pnpm --filter api deploy --prod --legacy /out

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
COPY --from=build /out/package.json ./package.json
COPY --from=build /repo/apps/api/ddl ./ddl
COPY --from=build /repo/apps/api/prompts ./prompts
COPY --from=build /repo/apps/web/dist ./web/dist
RUN addgroup -g 2000 medo-radar && adduser -u 2000 -G medo-radar -S -D -H medo-radar
USER 2000
ENV PORT=8080 MEDO_RADAR_WEB_DIST=/app/web/dist MEDO_RADAR_DDL_DIR=/app/ddl MEDO_RADAR_PROMPT_DIR=/app/prompts
EXPOSE 8080
CMD ["node", "dist/main.js"]
