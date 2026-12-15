FROM node:22-alpine
RUN apk add --no-cache ffmpeg python3 py3-pip ca-certificates \
 && pip install --no-cache-dir --break-system-packages yt-dlp
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV DATA_DIR=/data PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node", "server.js"]
