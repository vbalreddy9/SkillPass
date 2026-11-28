FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/batch-approval-service/package.json services/batch-approval-service/

RUN npm install --workspace=packages/shared --workspace=services/batch-approval-service

COPY packages/shared ./packages/shared
COPY services/batch-approval-service ./services/batch-approval-service

RUN npm run build --workspace=packages/shared && npm run build --workspace=services/batch-approval-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/batch-approval-service/package.json ./services/batch-approval-service/
COPY --from=builder /app/services/batch-approval-service/dist ./services/batch-approval-service/dist
COPY --from=builder /app/services/batch-approval-service/drizzle ./services/batch-approval-service/drizzle

EXPOSE 4001
CMD ["node", "services/batch-approval-service/dist/index.js"]
