FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json ./
RUN npm install
COPY . .
RUN npm run build
ENV NODE_ENV=production PORT=5000 DATA_DIR=/app/data DEFAULT_ENVIRONMENT=testnet ENABLE_LIVE_TRADING=false
EXPOSE 5000
CMD ["npm", "start"]
