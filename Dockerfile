FROM node:22-bookworm-slim

# Poppler (pdftotext, pdftoppm) + Tesseract OCR (svenska, finska, engelska)
RUN apt-get update && apt-get install -y --no-install-recommends \
    poppler-utils \
    tesseract-ocr \
    tesseract-ocr-swe \
    tesseract-ocr-fin \
    tesseract-ocr-eng \
    rclone \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY src/ ./src/
COPY public/ ./public/

ENV NODE_ENV=production
ENV PORT=8787
ENV DATA_DIR=/data

EXPOSE 8787

CMD ["node", "src/server.js"]
