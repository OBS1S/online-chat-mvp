FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node package.json server.mjs api.mjs ./
COPY --chown=node:node drizzle ./drizzle
COPY --chown=node:node docs ./docs
COPY --chmod=755 docker-entrypoint.sh ./
RUN apk add --no-cache su-exec
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["sh", "./docker-entrypoint.sh"]
