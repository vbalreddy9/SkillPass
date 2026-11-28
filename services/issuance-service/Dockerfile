FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/issuance-service/package.json services/issuance-service/

RUN npm install --workspace=packages/shared --workspace=services/issuance-service

COPY packages/shared ./packages/shared
COPY services/issuance-service ./services/issuance-service

RUN npm run build --workspace=packages/shared && npm run build --workspace=services/issuance-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/issuance-service/package.json ./services/issuance-service/
COPY --from=builder /app/services/issuance-service/dist ./services/issuance-service/dist
COPY --from=builder /app/services/issuance-service/drizzle ./services/issuance-service/drizzle

EXPOSE 4002
CMD ["node", "services/issuance-service/dist/index.js"]
