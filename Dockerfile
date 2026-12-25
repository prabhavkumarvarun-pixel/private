FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js tracing.js log.js metrics.js auth.js passwords.js signout.js attempts.js ratelimit.js cluster.js jobs.js accounts.js owners.js importer.js catalogs.js store.js backups.js platform.js native-push.js receipts.js ./
COPY public ./public
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
