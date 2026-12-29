# tms-chat

[![NestJS](https://img.shields.io/badge/NestJS-10.x-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com/)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-4.7-010101?logo=socketdotio)](https://socket.io/)
[![Encryption](https://img.shields.io/badge/Attachments-AES--256--GCM-2b5466)](#security--encryption)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)

Real-time messaging, encrypted file attachment, and voice message microservice for **VNH-TMS**.

---

## Architecture

```mermaid
flowchart LR
    CL["tms-client"] -->|"/socket.io + REST"| CH["tms-chat (:3050)\nNestJS + Socket.IO"]
    RD["Redis 7 Pub/Sub"] -->|"group.member.*"| CH
    CH --> DB[("PostgreSQL 16\ntms_chat")]
    CH --> VOL[("Docker Volume\nAES-256-GCM Uploads")]
    CH -->|"x-internal-secret"| NO["tms-notification (:3040)"]
```

## Core Capabilities

| Feature | Implementation Highlights |
| :--- | :--- |
| **Group & 1-1 Direct Chat** | Real-time Socket.IO rooms with per-tab unread counts and automatic membership sync from Redis Pub/Sub. |
| **Advisory Lock Dedup** | Uses PostgreSQL `pg_advisory_xact_lock` inside Prisma transactions so concurrent 1-1 chat requests never create duplicate DM rooms. |
| **Encrypted Files & Voice** | Supports images (including HEIC/HEIF), PDF, Word, Excel, and `MediaRecorder` voice clips up to **`25 MB`**. |
| **Room Mute & `@mention`** | Tracks `muted_until` (`1h \| 8h \| 24h \| forever \| off`) per room member; active `@mentioned` users still receive push alerts even when muted. |
| **Deep-Linked Push** | Dispatches async push requests to `tms-notification` pointing directly to `/chat?roomId=<roomId>`. |

## Security & Encryption

- Uploaded files are **never exposed as public static URLs**.
- Every attachment and voice clip is encrypted with **AES-256-GCM** using `CHAT_ATTACHMENT_KEY` and saved under a random storage identifier.
- `GET /api/chat/attachments/:id` strictly validates JWT identity and active room membership (`401` unauthenticated / `403` non-member) before decrypting and streaming bytes.

## Local Development

```bash
cp .env.example .env
pnpm install
pnpm prisma generate
pnpm start:dev   # http://localhost:3050
```

## CI/CD

GitHub Actions builds and pushes Docker images to Docker Hub on pushes to `develop` and `main` (PR checks scoped to `main`, with `concurrency` enabled).
