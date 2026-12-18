# 2.9.9 bundles V8 15.8.62.23 (fixes the JSON.parse() use-after-free, CVE-2026-143945)
# and retains the eMudhra intermediate distrust from 2.9.8.
FROM denoland/deno:2.9.9 AS main

WORKDIR /app

COPY deno.json deno.lock main.ts ./
COPY src ./src
COPY public ./public

RUN deno cache --frozen --unstable-kv main.ts

EXPOSE 3000
ENV NSITE_PORT="3000"

CMD ["run", "--frozen", "--cached-only", "--unstable-kv", "--allow-env", "--allow-net", "--allow-read", "--allow-write", "main.ts"]
