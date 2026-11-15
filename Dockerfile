FROM node:22-alpine
# Python and the OCI SDK for the admin script runner (scripts.json).
RUN apk add --no-cache python3 \
  && python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir oci
ENV PATH=/opt/venv/bin:$PATH
WORKDIR /app
COPY server.mjs admin.mjs scripts.json ./
COPY public ./public
ENV PORT=8080 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "server.mjs"]
