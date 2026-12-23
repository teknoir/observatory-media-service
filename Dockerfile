FROM node:22-slim

WORKDIR /usr/src/app

# Install FFmpeg with libfreetype support and clean apt cache
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .

USER node

EXPOSE 8000

# Run the application
CMD ["node", "index.js"]
