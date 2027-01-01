-- AlterTable
ALTER TABLE "ApiMonitor" ADD COLUMN     "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "isPublic" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "keyword" TEXT,
ADD COLUMN     "sslExpiresAt" TIMESTAMP(3),
ADD COLUMN     "timeoutMs" INTEGER NOT NULL DEFAULT 10000,
ALTER COLUMN "status" SET DEFAULT 'UNKNOWN';

-- AlterTable
ALTER TABLE "SecurityScan" ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'manual';

-- AlterTable
ALTER TABLE "Vulnerability" ADD COLUMN     "category" TEXT NOT NULL DEFAULT 'general',
ADD COLUMN     "evidence" TEXT,
ADD COLUMN     "fixedVersion" TEXT,
ADD COLUMN     "packageName" TEXT,
ADD COLUMN     "packageVersion" TEXT,
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'manual',
ADD COLUMN     "taskId" TEXT;

