# The bundle is plain JavaScript, so it is built once, on the builder's own
# architecture, and the final stage only copies files. No emulation is needed.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY src src
RUN npm run bundle

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app/build/server.cjs ./
COPY public public
COPY LICENSE ./
ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node", "server.cjs"]
