FROM oven/bun:1.3.6
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr ca-certificates libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui imagemagick fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY server.ts ./
USER bun
CMD ["bun", "run", "server.ts"]
