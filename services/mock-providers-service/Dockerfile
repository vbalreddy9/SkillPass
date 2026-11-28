FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/mock-providers-service/package.json services/mock-providers-service/

RUN npm install --workspace=packages/shared --workspace=services/mock-providers-service

COPY packages/shared ./packages/shared
COPY services/mock-providers-service ./services/mock-providers-service

RUN npm run build --workspace=packages/shared && npm run build --workspace=services/mock-providers-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/mock-providers-service/package.json ./services/mock-providers-service/
COPY --from=builder /app/services/mock-providers-service/dist ./services/mock-providers-service/dist

EXPOSE 4005
CMD ["node", "services/mock-providers-service/dist/index.js"]
