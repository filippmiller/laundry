FROM node:24-alpine
WORKDIR /app
ARG APP_GIT_SHA=unknown
ARG APP_GIT_TREE=unknown
ARG APP_BUILD_ID=unknown
ARG APP_IMAGE_DIGEST=
ENV APP_GIT_SHA=$APP_GIT_SHA \
    APP_GIT_TREE=$APP_GIT_TREE \
    APP_BUILD_ID=$APP_BUILD_ID \
    APP_IMAGE_DIGEST=$APP_IMAGE_DIGEST \
    EVIDENCE_STORAGE_DIR=/app/.evidence-storage
COPY package.json package-lock.json ./
RUN npm ci --omit=dev=false
COPY . .
RUN npm run web:build && mkdir -p /app/.evidence-storage && chown -R node:node /app
USER node
ENV NODE_ENV=production
EXPOSE 3000
# No image-level HEALTHCHECK on purpose. This image runs two roles: the API (an HTTP server)
# and the worker (a poller that serves no HTTP endpoint). A single image-level check can only
# be correct for one of them, and the wrong one marks the other permanently unhealthy. Each
# compose service therefore declares the check that matches its role.
CMD ["npm", "run", "start:api"]
