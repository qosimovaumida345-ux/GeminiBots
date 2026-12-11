FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends python3 git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install
COPY src ./src
RUN npm run typecheck && npx tsc

ENV PORT=8080
ENV SANDBOX_HOST=0.0.0.0
EXPOSE 8080

USER node
CMD ["node", "dist/index.js"]
