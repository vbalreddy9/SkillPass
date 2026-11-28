FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/realtime-service/package.json services/realtime-service/

RUN npm install --workspace=packages/shared --workspace=services/realtime-service

COPY packages/shared ./packages/shared
COPY services/realtime-service ./services/realtime-service

RUN npm run build --workspace=packages/shared && npm run build --workspace=services/realtime-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/realtime-service/package.json ./services/realtime-service/
COPY --from=builder /app/services/realtime-service/dist ./services/realtime-service/dist

EXPOSE 4004
CMD ["node", "services/realtime-service/dist/index.js"]
