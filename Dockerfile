FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src src
COPY web web
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8812 STATE=/state
USER 1000:1000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
