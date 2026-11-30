#!/bin/sh
set -eu
mkdir -p /app/data
chown node:node /app/data
chmod 700 /app/data
exec su-exec node:node node server.mjs