# Background Job Library

This directory contains the background job and scheduling infrastructure for Dorisio backend.

## Verification Document Cleanup

### Overview

The verification document cleanup system manages retention and deletion of CreatorVerificationDocument records based on the following policy:

- **Expired requests**: Delete immediately when `expiresAt < now`
- **Approved requests**: Retain for 7 years from request creation
- **Rejected requests**: Delete after 1 year from request creation

### Components

#### `verification-document-cleanup.ts`

Main cleanup service that:
- Queries documents based on retention rules
- Deletes from both database and storage layer
- Tracks cleanup statistics and errors
- Processes deletions in configurable batches

**Key function**: `cleanupVerificationDocuments(prisma: PrismaClient): Promise<CleanupStats>`

#### `cron-jobs.ts`

Scheduler for background tasks:
- Manages cron job registration and lifecycle
- Calculates next execution time using cron expressions
- Logs execution timing and errors

**Weekly cleanup**: Runs every Sunday at 2:00 AM UTC (cron: `0 2 * * 0`)

**Usage**:
```typescript
const scheduler = await initializeCronJobs(prisma);
// Runs cleanup weekly automatically
```

#### `storage.ts`

Storage abstraction layer:
- Provides `StorageAdapter` interface
- Default local filesystem implementation
- Placeholder for S3 integration

**Usage**:
```typescript
const storage = getStorageAdapter();
await storage.delete(storageKey);
```

### Testing

Unit tests in `verification-document-cleanup.test.ts` cover:
- Storage adapter interface
- Key tracking and deletion
- Error handling
- Batch operations

Run tests:
```bash
pnpm test:run
```

### Integration Notes

The cleanup service coordinates with:
- **Database**: Uses Prisma to query and delete documents
- **Storage**: Deletes from configured storage backend before DB deletion
- **Logging**: Records all operations and errors via logger

The index on `CreatorVerificationDocument.requestId` enables efficient filtering by request.
