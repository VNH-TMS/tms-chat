-- Drop existing index on group_id
DROP INDEX IF EXISTS idx_chat_rooms_group_id;

-- Add unique constraint on group_id
ALTER TABLE chat_rooms ADD CONSTRAINT uq_chat_rooms_group_id UNIQUE (group_id);