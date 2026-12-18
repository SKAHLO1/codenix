# Codenix test runner. Pinned base and lockfile, so the same image always runs the same Vitest.
# Built once with network access; every test run uses --network none.
FROM node@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0

WORKDIR /runner
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
# Trusted configuration lives outside the snapshot, which is mounted read-only at /runner/work.
COPY vitest.config.mjs run.mjs ./
# Vite bundles the config into node_modules/.vite-temp; the root is read-only at run time, so point it at /tmp.
RUN mkdir /runner/work && ln -s /tmp/vite-temp /runner/node_modules/.vite-temp && chown -R root:root /runner && chmod -R a-w /runner

USER node
ENV NODE_ENV=test CI=1
ENTRYPOINT ["node", "/runner/run.mjs"]
