# tms-chat

Real-time messaging, encrypted attachment, and voice message microservice for **VNH-TMS**, built with **NestJS**, **Prisma 6**, **Socket.IO**, and **PostgreSQL 16**.

## Key Features

- **Group & 1-1 Direct Chat:** Real-time messaging over Socket.IO with unread counts and automatic room membership synchronization from Redis Pub/Sub (`group.member.added` / `removed`).
- **Advisory-Lock Deduplication:** Prevents duplicate 1-1 DM rooms under concurrent requests using PostgreSQL `pg_advisory_xact_lock` inside transactions.
- **AES-256-GCM Encrypted Attachments & Voice:** Supports images (including HEIC/HEIF), PDF, Word, Excel, and `MediaRecorder` voice clips up to **`25 MB`**. Files are encrypted at rest with random storage names and streamed solely through `GET /api/chat/attachments/:id` after JWT and room-member authorization (`401` / `403`).
- **Mute Durations & `@mention` Override:** Stores `muted_until` per room member (`1h | 8h | 24h | forever | off`) and overrides room mute when a member is explicitly `@mentioned`.
- **Deep-Linked Push Triggers:** Calls `tms-notification` asynchronously (`x-internal-secret`) to send Web Push alerts pointing directly to `/chat?roomId=<roomId>`.

## Tech Stack

- NestJS, TypeScript, Socket.IO `^4.7.4`
- Prisma `^6.0.0`, PostgreSQL `16` (`tms_chat` DB)
- Redis `7` (`ioredis`), Node.js `crypto` (AES-256-GCM)

## Local Development

```bash
cp .env.example .env         # Set DATABASE_URL, REDIS_URL, CHAT_ATTACHMENT_KEY, INTERNAL_SERVICE_SECRET
pnpm install
pnpm prisma generate
pnpm start:dev               # Runs on http://localhost:3050
```

## CI/CD

GitHub Actions builds and pushes the Docker image on pushes to `develop` and `main` (`concurrency` enabled, PR checks scoped to `main`).
