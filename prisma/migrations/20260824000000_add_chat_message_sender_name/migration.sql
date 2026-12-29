-- Persist the display name captured from the authenticated sender.
-- Nullable to preserve all existing chat-message rows.
ALTER TABLE "chat_messages"
ADD COLUMN "sender_name" VARCHAR(255);
