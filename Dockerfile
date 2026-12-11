# Build: compile the whole app into one Bun binary, then ship it on a slim base.
FROM node:24-bookworm AS build
WORKDIR /app
RUN npm install -g bun
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund
RUN npm run build && npm run build:web \
 && bun build packages/cli/dist/index.js --compile --minify --outfile /out/openlabel \
 && cp -r packages/web/dist /out/web

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends fonts-liberation fonts-dejavu-core cups-client ca-certificates \
 && rm -rf /var/lib/apt/lists/* && useradd -m openlabel && mkdir /data && chown openlabel /data
COPY --from=build /out /opt/openlabel
USER openlabel
ENV OPENLABEL_DATA_DIR=/data HOST=0.0.0.0 PORT=3000
VOLUME /data
EXPOSE 3000
# Account sign-in is on by default, so remote clients sign in normally; OPENLABEL_TOKENS adds legacy bearer tokens.
CMD ["/opt/openlabel/openlabel", "serve"]
