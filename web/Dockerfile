# Built from the folder that scripts/context.sh makes, not from web/ itself:
#   scripts/context.sh /tmp/web-context && docker build -t mission-control-web /tmp/web-context
FROM node:24.23.0-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
RUN corepack enable && corepack prepare pnpm@10.29.3 --activate
WORKDIR /build/web
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY src ../src
COPY web/src ./src
COPY web/scripts/build.mjs ./scripts/
RUN node scripts/build.mjs

FROM node:24.23.0-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ENV NODE_ENV=production PORT=8080
WORKDIR /app
# One bundled file. No node_modules and no source.
COPY --from=build /build/web/dist/server.cjs ./
USER node
EXPOSE 8080
CMD ["node", "--max-old-space-size=400", "server.cjs"]
