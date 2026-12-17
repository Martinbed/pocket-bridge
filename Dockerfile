FROM node:20-alpine
WORKDIR /app
COPY package.json server.mjs ./
COPY lib ./lib
COPY web ./web
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    BRIDGE_DATA=/data
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "server.mjs"]
