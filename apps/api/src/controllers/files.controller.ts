import {
  Body, Controller, Delete, Get, Headers, HttpException, Param, Post, Query, Req, Res,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hasPermission, type WorkspaceRole } from '@devpilot/shared';
import { DevPilotService } from '../devpilot.service';
import { enterTenantContext, runWithTenantContext } from '../prisma-store';
import type { StoredFileProvider, StoredFileRecord, UserRecord } from '../store';
import {
  HttpMalwareScanner, LocalFsStorage, StorageError, StorageService,
  UnavailableMalwareScanner, sha256Hex, type StorageProvider,
} from '../storage';
import { s3FromEnv } from '../storage/s3';
import { type BodyDto } from './shared';

/**
 * Phase 10 (W8) — workspace files on the W2 storage abstraction.
 *
 * Routes (all tenant-gated; non-members get 404, members without the
 * permission get 403, cross-tenant file ids get 404):
 *   POST   workspaces/:id/files                 upload (JSON base64 or raw body)
 *   GET    workspaces/:id/files                 list + quota usage
 *   GET    workspaces/:id/files/:fileId         metadata
 *   GET    workspaces/:id/files/:fileId/download  stream bytes, or
 *          ?mode=presign -> { downloadUrl } (S3/MinIO/R2 only; local FS
 *          returns an explicit 501 instead of a fake URL)
 *   POST   workspaces/:id/files/:fileId/attach  link to a chat message
 *   DELETE workspaces/:id/files/:fileId         soft-delete + object delete
 *
 * Honesty rules: scanStatus is 'unavailable' when no malware scanner is
 * configured (never a fake 'clean'); in production (or FILE_SCAN_REQUIRED=1)
 * uploads are rejected 503 while scanning is unavailable, and in production
 * without S3 config or an explicit STORAGE_LOCAL_DIR uploads/downloads are
 * 503 storage_not_configured rather than silently using a dev directory.
 * The HTTP body cap (hardening middleware, BODY_LIMIT default 1mb) bounds
 * upload size until the file routes join the large-body allowlist.
 */

function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}
const now = () => new Date().toISOString();
const PURPOSES = ['document', 'attachment', 'export', 'avatar', 'other'] as const;

interface RawReq {
  headers: Record<string, string | string[] | undefined>;
  rawBody?: Buffer;
  body?: unknown;
}
interface RawRes {
  status: (code: number) => RawRes;
  setHeader: (k: string, v: string) => void;
  end: (chunk?: Buffer | string) => void;
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
export function fileMaxBytes(): number {
  return envInt('FILE_MAX_BYTES', 25 * 1024 * 1024);
}
export function fileQuotaBytes(): number {
  return envInt('FILE_QUOTA_BYTES_PER_WORKSPACE', 100 * 1024 * 1024);
}

interface ResolvedStorage {
  service: StorageService;
  providerLabel: StoredFileProvider;
  bucket: string | null;
  backend: string;
}

let storageCache: { signature: string; resolved: ResolvedStorage | null } | null = null;

/** Storage from env, rebuilt when the relevant env changes (ops/tests).
 *  Null = not configured for this environment (production without S3 or an
 *  explicit local dir) — callers return 503, never a silent fallback. */
function resolveStorage(store: DevPilotService['store']): ResolvedStorage | null {
  const keys = ['S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_REGION', 'S3_ENDPOINT',
    'STORAGE_LOCAL_DIR', 'STORAGE_PROVIDER', 'MALWARE_SCANNER_URL', 'FILE_SCAN_REQUIRED',
    'FILE_MAX_BYTES', 'NODE_ENV'];
  const signature = keys.map((k) => process.env[k] ?? '').join('\u0000');
  if (storageCache && storageCache.signature === signature) return storageCache.resolved;

  const s3 = s3FromEnv(process.env);
  let provider: StorageProvider | null = null;
  let providerLabel: StoredFileProvider = 'local';
  let bucket: string | null = null;
  if (s3) {
    provider = s3;
    bucket = process.env.S3_BUCKET ?? null;
    const endpoint = process.env.S3_ENDPOINT ?? '';
    providerLabel = process.env.STORAGE_PROVIDER === 'minio' || /minio/i.test(endpoint)
      ? 'minio'
      : process.env.STORAGE_PROVIDER === 'r2' || /r2\.cloudflarestorage\.com/i.test(endpoint)
        ? 'r2' : 's3';
  } else if (process.env.STORAGE_LOCAL_DIR || process.env.NODE_ENV !== 'production') {
    provider = new LocalFsStorage(process.env.STORAGE_LOCAL_DIR ?? '.devpilot-storage');
    providerLabel = 'local';
  }
  let resolved: ResolvedStorage | null = null;
  if (provider) {
    resolved = {
      providerLabel, bucket, backend: provider.backend,
      service: new StorageService(provider, {
        maxBytes: fileMaxBytes(),
        // DB-backed quota: the StoredFile rows are the source of truth, so
        // record() is a no-op and check() reads current usage. (Concurrent
        // uploads can both pass the check; usage is reconciled by the rows
        // themselves and the next upload sees the true total.)
        quota: {
          check: async (tenantId, incomingBytes) => {
            const used = await store.storedFileUsageBytes(tenantId);
            if (used + incomingBytes > fileQuotaBytes()) {
              throw new StorageError('quota_exceeded',
                `workspace file quota exceeded: ${used}+${incomingBytes} > ${fileQuotaBytes()} bytes`);
            }
          },
          record: async () => undefined,
          usage: async (tenantId) => ({
            usedBytes: await store.storedFileUsageBytes(tenantId),
            limitBytes: fileQuotaBytes(),
          }),
        },
        scanner: process.env.MALWARE_SCANNER_URL
          ? new HttpMalwareScanner(process.env.MALWARE_SCANNER_URL)
          : new UnavailableMalwareScanner(),
        requireScan: process.env.NODE_ENV === 'production' || process.env.FILE_SCAN_REQUIRED === '1',
      }),
    };
  }
  storageCache = { signature, resolved };
  return resolved;
}

function publicFile(f: StoredFileRecord) {
  return {
    id: f.id, workspaceId: f.workspaceId, name: f.originalName, originalName: f.originalName,
    mimeType: f.mimeType, sizeBytes: f.sizeBytes, checksumSha256: f.checksumSha256,
    provider: f.provider, purpose: f.purpose, scanStatus: f.scanStatus,
    scannedAt: f.scannedAt, scanDetails: f.scanDetails, uploadedById: f.uploadedById,
    metadata: f.metadata, createdAt: f.createdAt, updatedAt: f.updatedAt,
  };
}

function safeName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\x00-\x1f\x7f"]/g, '').slice(0, 200).trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') fail(400, 'validation', 'a valid file name is required');
  return cleaned;
}

function storageErrorToHttp(err: unknown): never {
  if (err instanceof StorageError) {
    const status = err.code === 'file_too_large' || err.code === 'quota_exceeded' ? 413
      : err.code === 'mime_not_allowed' ? 415
        : err.code === 'malware_detected' ? 422
          : err.code === 'scan_unavailable' ? 503
            : err.code === 'not_found' ? 404 : 400;
    fail(status, err.code, err.message);
  }
  throw err;
}

@Controller('api/v1')
export class FilesController {
  constructor(private readonly svc: DevPilotService) {}

  /** Same tenant/RBAC gate as DevPilotService.requirePermission (private):
   *  membership lookup under a user-only context, 404 for non-members,
   *  403 for members lacking the permission, then bind the tenant context
   *  so RLS enforces the same boundary on every store operation. */
  private async gate(user: UserRecord, workspaceId: string, permission: string): Promise<WorkspaceRole> {
    const { workspace, member } = await runWithTenantContext({ userId: user.id }, async () => {
      const ws = await this.svc.store.findWorkspace(workspaceId);
      const mem = ws ? await this.svc.store.findMember(workspaceId, user.id) : undefined;
      return { workspace: ws, member: mem };
    });
    if (!workspace || !member) fail(404, 'not_found', 'workspace not found');
    if (!hasPermission(member!.role, permission)) {
      fail(403, 'forbidden', `role ${member!.role} lacks ${permission}`);
    }
    enterTenantContext({ workspaceId, userId: user.id });
    return member!.role;
  }

  private storage(): ResolvedStorage {
    const resolved = resolveStorage(this.svc.store);
    if (!resolved) {
      fail(503, 'storage_not_configured',
        'object storage is not configured (set S3_BUCKET/S3_ACCESS_KEY/S3_SECRET_KEY or STORAGE_LOCAL_DIR)');
    }
    return resolved!;
  }

  private async audit(workspaceId: string, actorId: string, action: string,
    entityId: string, metadata: Record<string, unknown>) {
    await this.svc.store.createAudit({
      id: randomUUID(), workspaceId, actorId, action,
      entityType: 'stored_file', entityId, metadata, createdAt: now(),
    });
  }

  private async fileInWorkspace(workspaceId: string, fileId: string): Promise<StoredFileRecord> {
    const file = await this.svc.store.findStoredFile(fileId);
    // Cross-tenant ids are indistinguishable from unknown ids (404).
    if (!file || file.workspaceId !== workspaceId || file.deletedAt) {
      fail(404, 'not_found', 'file not found');
    }
    return file!;
  }

  @Post('workspaces/:id/files')
  async upload(
    @Headers('authorization') auth: string | undefined,
    @Param('id') workspaceId: string,
    @Body() body: BodyDto,
    @Req() req: RawReq,
    @Query('purpose') purposeQuery?: string,
  ) {
    const user = await this.svc.requireUser(auth);
    await this.gate(user, workspaceId, 'project:write');
    const storage = this.storage();

    let name: string;
    let contentType: string;
    let data: Buffer;
    let purposeRaw: unknown;
    let metadata: Record<string, unknown> = {};
    const contentTypeHeader = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentTypeHeader === 'application/json' || body?.contentBase64 !== undefined) {
      name = safeName(body?.name ?? body?.originalName ?? body?.filename);
      contentType = typeof (body?.contentType ?? body?.mimeType) === 'string'
        ? String(body.contentType ?? body.mimeType) : 'application/octet-stream';
      if (typeof body?.contentBase64 !== 'string' || !body.contentBase64) {
        fail(400, 'validation', 'contentBase64 is required for JSON uploads');
      }
      data = Buffer.from(body.contentBase64 as string, 'base64');
      purposeRaw = body?.purpose;
      if (body?.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
        metadata = body.metadata as Record<string, unknown>;
      }
    } else {
      // Raw binary upload: body bytes are the file, name via header.
      const headerName = req.headers['x-file-name'];
      let decoded = '';
      try { decoded = decodeURIComponent(Array.isArray(headerName) ? headerName[0] : headerName ?? ''); }
      catch { decoded = ''; }
      name = safeName(decoded);
      contentType = contentTypeHeader || 'application/octet-stream';
      data = req.rawBody ?? Buffer.alloc(0);
      purposeRaw = purposeQuery;
    }
    if (JSON.stringify(metadata).length > 4096) fail(400, 'validation', 'metadata exceeds 4096 bytes');
    const purpose = typeof purposeRaw === 'string' && (PURPOSES as readonly string[]).includes(purposeRaw)
      ? purposeRaw : 'other';

    const fileId = randomUUID();
    let stored;
    try {
      stored = await storage.service.put(workspaceId, `${fileId}/${name}`, data, { contentType });
    } catch (err) {
      return storageErrorToHttp(err);
    }
    const ts = now();
    const record: StoredFileRecord = {
      id: fileId, workspaceId, storageKey: stored.key, bucket: storage.bucket,
      provider: storage.providerLabel, originalName: name,
      mimeType: contentType.split(';')[0].trim().toLowerCase(),
      sizeBytes: data.length, checksumSha256: sha256Hex(data), uploadedById: user.id,
      scanStatus: stored.scan.status === 'clean' ? 'clean'
        : stored.scan.status === 'infected' ? 'infected' : 'unavailable',
      scannedAt: stored.scan.status === 'unavailable' ? null : ts,
      scanDetails: stored.scan.status === 'clean'
        ? { status: 'clean', scanner: stored.scan.scanner }
        : { status: stored.scan.status, detail: stored.scan.detail },
      purpose, metadata, deletedAt: null, createdAt: ts, updatedAt: ts,
    };
    try {
      await this.svc.store.createStoredFile(record);
    } catch (err) {
      // Metadata is the quota/tenant record; without it the object is an
      // orphan — remove it best-effort and surface the failure.
      await storage.service.delete(workspaceId, stored.key).catch(() => false);
      throw err;
    }
    await this.audit(workspaceId, user.id, 'file.upload', fileId, {
      name, mimeType: record.mimeType, sizeBytes: record.sizeBytes,
      scanStatus: record.scanStatus, purpose,
    });
    return { file: publicFile(record), storageBackend: storage.backend };
  }

  @Get('workspaces/:id/files')
  async list(
    @Headers('authorization') auth: string | undefined,
    @Param('id') workspaceId: string,
    @Query('purpose') purpose?: string,
    @Query('messageId') messageId?: string,
  ) {
    const user = await this.svc.requireUser(auth);
    await this.gate(user, workspaceId, 'workspace:read');
    let files = await this.svc.store.listStoredFiles(workspaceId);
    if (purpose) files = files.filter((f) => f.purpose === purpose);
    if (messageId) files = files.filter((f) => f.metadata.chatMessageId === messageId);
    return {
      files: files.map(publicFile),
      usage: {
        usedBytes: await this.svc.store.storedFileUsageBytes(workspaceId),
        quotaBytes: fileQuotaBytes(),
        maxFileBytes: fileMaxBytes(),
      },
    };
  }

  @Get('workspaces/:id/files/:fileId')
  async getOne(
    @Headers('authorization') auth: string | undefined,
    @Param('id') workspaceId: string,
    @Param('fileId') fileId: string,
  ) {
    const user = await this.svc.requireUser(auth);
    await this.gate(user, workspaceId, 'workspace:read');
    return { file: publicFile(await this.fileInWorkspace(workspaceId, fileId)) };
  }

  @Get('workspaces/:id/files/:fileId/download')
  async download(
    @Headers('authorization') auth: string | undefined,
    @Param('id') workspaceId: string,
    @Param('fileId') fileId: string,
    @Query('mode') mode: string | undefined,
    @Res() res: RawRes,
  ) {
    const user = await this.svc.requireUser(auth);
    await this.gate(user, workspaceId, 'workspace:read');
    const file = await this.fileInWorkspace(workspaceId, fileId);
    // Download policy (docs/phase10-schema.md): clean files, plus explicit
    // skipped/unavailable only outside production where uploads were allowed
    // unscanned and the status is shown to the user as-is. Pending/failed/
    // infected are never downloadable.
    const downloadable = file.scanStatus === 'clean'
      || ((file.scanStatus === 'skipped' || file.scanStatus === 'unavailable')
        && process.env.NODE_ENV !== 'production');
    if (!downloadable) {
      fail(409, 'file_not_downloadable',
        `file scan status is ${file.scanStatus}; download is blocked until it is clean`);
    }
    const storage = this.storage();
    if (mode === 'presign') {
      let url: string | null = null;
      try {
        url = await storage.service.presign(workspaceId, file.storageKey, 'get', 300);
      } catch (err) {
        return storageErrorToHttp(err);
      }
      if (!url) {
        fail(501, 'presign_not_supported',
          `storage backend ${storage.backend} cannot presign; use the streaming download`);
      }
      await this.audit(workspaceId, user.id, 'file.download', fileId, { mode: 'presign' });
      res.status(200).setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ downloadUrl: url, expiresInSeconds: 300 }));
      return;
    }
    let data: Buffer;
    try {
      ({ data } = await storage.service.get(workspaceId, file.storageKey));
    } catch (err) {
      return storageErrorToHttp(err);
    }
    await this.audit(workspaceId, user.id, 'file.download', fileId, { mode: 'stream' });
    const filename = safeName(file.originalName ?? file.id);
    res.status(200);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Length', String(data!.length));
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(data!);
  }

  /** Link a file to a chat message (attachment). The link lives on
   *  StoredFile.metadata ({chatMessageId, channelId}); list files with
   *  ?messageId= to render a message's attachments. The chat message
   *  payload itself is owned by the collab service and does not embed
   *  attachments yet — documented in docs/phase10-files-admin.md. */
  @Post('workspaces/:id/files/:fileId/attach')
  async attach(
    @Headers('authorization') auth: string | undefined,
    @Param('id') workspaceId: string,
    @Param('fileId') fileId: string,
    @Body() body: BodyDto,
  ) {
    const user = await this.svc.requireUser(auth);
    await this.gate(user, workspaceId, 'chat:write');
    const file = await this.fileInWorkspace(workspaceId, fileId);
    const messageId = typeof body?.messageId === 'string' ? body.messageId : '';
    if (!messageId) fail(400, 'validation', 'messageId is required');
    const message = await this.svc.store.getBusinessEntity('message', messageId);
    if (!message || message.workspaceId !== workspaceId) fail(404, 'not_found', 'message not found');
    const updated: StoredFileRecord = {
      ...file, purpose: 'attachment', updatedAt: now(),
      metadata: {
        ...file.metadata, chatMessageId: messageId,
        channelId: typeof message.channelId === 'string' ? message.channelId : null,
      },
    };
    await this.svc.store.updateStoredFile(updated);
    await this.audit(workspaceId, user.id, 'file.attach', fileId, { messageId });
    return { file: publicFile(updated) };
  }

  @Delete('workspaces/:id/files/:fileId')
  async remove(
    @Headers('authorization') auth: string | undefined,
    @Param('id') workspaceId: string,
    @Param('fileId') fileId: string,
  ) {
    const user = await this.svc.requireUser(auth);
    const role = await this.gate(user, workspaceId, 'workspace:read');
    const file = await this.fileInWorkspace(workspaceId, fileId);
    const canDelete = hasPermission(role, 'project:delete') || file.uploadedById === user.id;
    if (!canDelete) fail(403, 'forbidden', 'only the uploader or a workspace admin can delete this file');
    const ts = now();
    await this.svc.store.updateStoredFile({ ...file, deletedAt: ts, updatedAt: ts });
    // Soft-delete frees quota immediately; object removal is best-effort
    // here and reported honestly (a GC worker can retry orphans).
    let objectDeleted = false;
    const resolved = resolveStorage(this.svc.store);
    if (resolved) {
      objectDeleted = await resolved.service.delete(workspaceId, file.storageKey).catch(() => false);
    }
    await this.audit(workspaceId, user.id, 'file.delete', fileId, { objectDeleted });
    return { deleted: true, id: fileId, objectDeleted };
  }
}
