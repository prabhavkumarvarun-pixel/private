FROM node:22-alpine
WORKDIR /app
COPY package.json server.js auth.js accounts.js owners.js importer.js mailer.js verify.js catalogs.js ./
COPY public ./public
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
