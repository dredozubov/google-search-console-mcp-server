# Google Search Console MCP Server - Custom Build
# Extended with batch inspection, performance detection, and quick wins tools

FROM node:20-alpine

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy built application
COPY build/ ./build/

# Set environment variables
ENV NODE_ENV=production

# The MCP server uses stdio transport, not HTTP
# No port exposure needed

# Run as non-root user for security
RUN addgroup -g 1001 -S nodejs && \
    adduser -S mcp -u 1001 -G nodejs
USER mcp

# Entry point
ENTRYPOINT ["node", "build/index.js"]
