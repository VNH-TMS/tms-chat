import { BadRequestException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

export interface UploadedAttachmentFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface StoredEncryptedFile {
  storageKey: string;
  iv: string;
  authTag: string;
  safeName: string;
  mimeType: string;
  isImage: boolean;
  isAudio: boolean;
}

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

const ALLOWED_TYPES: Record<string, { mime: string; isImage: boolean; isAudio?: boolean }> = {
  '.jpg': { mime: 'image/jpeg', isImage: true },
  '.jpeg': { mime: 'image/jpeg', isImage: true },
  '.png': { mime: 'image/png', isImage: true },
  '.webp': { mime: 'image/webp', isImage: true },
  '.gif': { mime: 'image/gif', isImage: true },
  '.heic': { mime: 'image/heic', isImage: true },
  '.heif': { mime: 'image/heif', isImage: true },
  '.webm': { mime: 'audio/webm', isImage: false, isAudio: true },
  '.mp4': { mime: 'audio/mp4', isImage: false, isAudio: true },
  '.m4a': { mime: 'audio/mp4', isImage: false, isAudio: true },
  '.ogg': { mime: 'audio/ogg', isImage: false, isAudio: true },
  '.wav': { mime: 'audio/wav', isImage: false, isAudio: true },
  '.pdf': { mime: 'application/pdf', isImage: false },
  '.doc': { mime: 'application/msword', isImage: false },
  '.docx': {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    isImage: false,
  },
  '.xls': { mime: 'application/vnd.ms-excel', isImage: false },
  '.xlsx': {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    isImage: false,
  },
};

@Injectable()
export class AttachmentStorageService {
  private readonly logger = new Logger(AttachmentStorageService.name);
  private readonly uploadDir: string;
  private readonly key: Buffer;

  constructor() {
    this.uploadDir = resolve(process.env.CHAT_UPLOAD_DIR || '/app/uploads');
    const rawSecret =
      process.env.CHAT_ATTACHMENT_KEY ||
      process.env.CHAT_SOCKET_TICKET_SECRET ||
      process.env.INTERNAL_SECRET ||
      'dev-fallback-attachment-key';
    this.key = createHash('sha256').update(rawSecret).digest();

    try {
      if (!existsSync(this.uploadDir)) {
        mkdirSync(this.uploadDir, { recursive: true });
      }
      this.logger.log(`Encrypted chat attachment storage ready at ${this.uploadDir}`);
    } catch (error) {
      this.logger.error(`Failed to initialize upload directory: ${String(error)}`);
    }
  }

  validateAndStore(file: UploadedAttachmentFile): StoredEncryptedFile {
    if (!file || !file.buffer || file.size <= 0) {
      this.logger.warn('Rejected empty attachment upload');
      throw new BadRequestException('Không tìm thấy tệp tải lên.');
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
      this.logger.warn(`Rejected oversized attachment: ${sizeMb} MB`);
      throw new BadRequestException(
        `Tệp/hình ảnh quá nặng (${sizeMb} MB). Giới hạn tối đa là 25 MB.`,
      );
    }

    const original = (file.originalname || 'file').replace(/[\r\n]/g, ' ').trim();
    const ext = extname(original).toLowerCase();
    const rawMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    let typeRule = ALLOWED_TYPES[ext];
    // For browser-recorded audio containers (.webm / .mp4), require audio/* MIME
    if (typeRule?.isAudio && rawMime && !rawMime.startsWith('audio/')) {
      typeRule = undefined as unknown as { mime: string; isImage: boolean; isAudio?: boolean };
    }
    // Fallback to MIME type if mobile browser strips the extension
    if (!typeRule && rawMime) {
      const entry = Object.values(ALLOWED_TYPES).find(
        (rule) => rule.mime === rawMime,
      );
      if (entry) typeRule = entry;
    }
    if (!typeRule) {
      this.logger.warn(
        `Rejected unsupported attachment: name="${original}" ext="${ext}" mime="${file.mimetype}"`,
      );
      throw new BadRequestException(
        `Định dạng "${ext || file.mimetype || 'không xác định'}" chưa được hỗ trợ. Hỗ trợ: JPG, PNG, WebP, GIF, HEIC, âm thanh (MP4/WebM/M4A/OGG/WAV), PDF, Word, Excel.`,
      );
    }

    const safeName = original.replace(/[\\/:"*?<>|]+/g, '_').slice(0, 200) || `file${ext}`;
    const storageKey = `${randomUUID()}.enc`;
    const filePath = this.safePath(storageKey);

    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(file.buffer), cipher.final()]);
    const authTag = cipher.getAuthTag();

    try {
      if (!existsSync(this.uploadDir)) {
        mkdirSync(this.uploadDir, { recursive: true });
      }
      writeFileSync(filePath, encrypted, { mode: 0o600 });
    } catch (error) {
      this.logger.error(`Failed to store encrypted attachment: ${String(error)}`);
      throw new InternalServerErrorException('Unable to save attachment');
    }

    return {
      storageKey,
      iv: iv.toString('hex'),
      authTag: authTag.toString('hex'),
      safeName,
      mimeType: typeRule.mime,
      isImage: typeRule.isImage,
      isAudio: Boolean(typeRule.isAudio),
    };
  }

  readDecrypted(storageKey: string, ivHex: string, authTagHex: string): Buffer {
    const filePath = this.safePath(storageKey);
    if (!existsSync(filePath)) {
      throw new InternalServerErrorException('Attachment file not found on storage');
    }
    try {
      const ciphertext = readFileSync(filePath);
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.key,
        Buffer.from(ivHex, 'hex'),
      );
      decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (error) {
      this.logger.error(`Failed to decrypt attachment ${storageKey}: ${String(error)}`);
      throw new InternalServerErrorException('Unable to decrypt attachment');
    }
  }

  removeQuietly(storageKey: string): void {
    try {
      const filePath = this.safePath(storageKey);
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch {
      // ignore cleanup failures
    }
  }

  private safePath(storageKey: string): string {
    if (!/^[0-9a-f-]{36}\.enc$/i.test(storageKey)) {
      throw new BadRequestException('Invalid storage key');
    }
    return join(this.uploadDir, storageKey);
  }
}
