-- CreateTable
CREATE TABLE "chat_message_reads" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "user_name" VARCHAR(255) NOT NULL,
    "read_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_message_reads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "uq_chat_message_read_message_user" ON "chat_message_reads"("message_id", "user_id");

-- CreateIndex
CREATE INDEX "idx_chat_message_read_message_id" ON "chat_message_reads"("message_id");

-- CreateIndex
CREATE INDEX "idx_chat_message_read_user_id" ON "chat_message_reads"("user_id");

-- AddForeignKey
ALTER TABLE "chat_message_reads" ADD CONSTRAINT "chat_message_reads_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
