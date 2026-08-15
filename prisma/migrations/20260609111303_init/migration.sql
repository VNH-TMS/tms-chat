-- CreateTable
CREATE TABLE "chat_rooms" (
    "id" UUID NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "room_type" VARCHAR(50) NOT NULL,
    "group_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_room_members" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" VARCHAR(50) NOT NULL DEFAULT 'member',
    "joined_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "left_at" TIMESTAMP(3),

    CONSTRAINT "chat_room_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_messages" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "sender_id" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "message_type" VARCHAR(50) NOT NULL DEFAULT 'text',
    "is_edited" BOOLEAN NOT NULL DEFAULT false,
    "edited_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_chat_rooms_group_id" ON "chat_rooms"("group_id");

-- CreateIndex
CREATE INDEX "idx_chat_rooms_created_by" ON "chat_rooms"("created_by");

-- CreateIndex
CREATE INDEX "idx_chat_rooms_room_type" ON "chat_rooms"("room_type");

-- CreateIndex
CREATE INDEX "idx_chat_rooms_created_at" ON "chat_rooms"("created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_chat_room_members_room_id" ON "chat_room_members"("room_id");

-- CreateIndex
CREATE INDEX "idx_chat_room_members_user_id" ON "chat_room_members"("user_id");

-- CreateIndex
CREATE INDEX "idx_chat_room_members_left_at" ON "chat_room_members"("left_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_chat_room_members_room_user" ON "chat_room_members"("room_id", "user_id");

-- CreateIndex
CREATE INDEX "idx_chat_messages_room_id" ON "chat_messages"("room_id");

-- CreateIndex
CREATE INDEX "idx_chat_messages_sender_id" ON "chat_messages"("sender_id");

-- CreateIndex
CREATE INDEX "idx_chat_messages_created_at" ON "chat_messages"("created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_chat_messages_room_recent" ON "chat_messages"("room_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "chat_room_members" ADD CONSTRAINT "chat_room_members_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "chat_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "chat_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
