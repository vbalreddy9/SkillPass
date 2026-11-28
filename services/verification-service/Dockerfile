FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/verification-service/package.json services/verification-service/

RUN npm install --workspace=packages/shared --workspace=services/verification-service

COPY packages/shared ./packages/shared
COPY services/verification-service ./services/verification-service

RUN npm run build --workspace=packages/shared && npm run build --workspace=services/verification-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/verification-service/package.json ./services/verification-service/
COPY --from=builder /app/services/verification-service/dist ./services/verification-service/dist
COPY --from=builder /app/services/verification-service/drizzle ./services/verification-service/drizzle

EXPOSE 4003
CMD ["node", "services/verification-service/dist/index.js"]
