import {
  AlertDeliveryAttemptRecord,
  AlertQueryOptions,
  CatalogChangeEventRecord,
  ChangeEventQueryOptions,
  CreateAlertResult,
  CreateCatalogChangeEventInput,
  CreateChangeEventResult,
  CreateMerchantAlertInput,
  CreateProductSnapshotInput,
  CreateRecoveryEventInput,
  CreateRecoveryEventResult,
  CreateRiskIssueInput,
  CreateRiskIssueResult,
  CreateSnapshotResult,
  CreateVerificationRunInput,
  CreateVerificationRunResult,
  MerchantAlertRecord,
  ProductSnapshotRecord,
  ProtectionStoreError,
  RecoveryHistoryQueryOptions,
  RecoveryStatus,
  RecoveryWorkflowEventRecord,
  RecordAlertDeliveryAttemptInput,
  RiskIssueQueryOptions,
  RiskIssueRecord,
  SnapshotQueryOptions,
  StorefrontVerificationRunRecord,
  VerificationRunQueryOptions,
} from '../../domain/protection';
import {
  assertRecoveryResolutionEvidence,
  assertValidPriorityScore,
  assertValidTenantContext,
  assertValidWorkspaceId,
  clampQueryLimit,
  clampQueryOffset,
  generateProtectionId,
  normalizeAndValidateFinancialImpact,
  normalizeIsoTimestamp,
  PROTECTION_FK_FIX_MIGRATION_FILE,
  PROTECTION_REQUIRED_MIGRATIONS,
  ProtectionRepository,
  ProtectionSchemaReadinessResult,
  RiskIssueListQueryOptions,
  RiskIssueListResult,
  RiskIssueSortField,
  RiskIssueSortOrder,
  RiskIssueSummaryCounts,
} from './protectionRepository';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function inRange(iso: string, since?: string, until?: string): boolean {
  const ts = new Date(iso).getTime();
  if (since && ts < new Date(since).getTime()) return false;
  if (until && ts > new Date(until).getTime()) return false;
  return true;
}

/**
 * Isolated in-memory implementation of ProtectionRepository for development and automated tests only.
 * Mirrors PostgreSQL composite tenant FKs, idempotency constraints, duplicate suppression,
 * and evidence-backed recovery rules.
 */
export class ProtectionMemoryStore implements ProtectionRepository {
  private readonly snapshots = new Map<string, ProductSnapshotRecord>();
  private readonly changeEvents = new Map<string, CatalogChangeEventRecord>();
  private readonly verificationRuns = new Map<string, StorefrontVerificationRunRecord>();
  private readonly riskIssues = new Map<string, RiskIssueRecord>();
  private readonly alerts = new Map<string, MerchantAlertRecord>();
  private readonly alertDeliveryAttempts = new Map<string, AlertDeliveryAttemptRecord>();
  private readonly recoveryEvents = new Map<string, RecoveryWorkflowEventRecord>();
  private snapshotSequence = 0;
  private readonly snapshotInsertionOrder = new Map<string, number>();

  private key(workspaceId: string, id: string): string {
    return `${workspaceId}::${id}`;
  }

  private compareSnapshotsDesc(a: ProductSnapshotRecord, b: ProductSnapshotRecord): number {
    const capturedDiff = new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime();
    if (capturedDiff !== 0) return capturedDiff;
    const createdDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    if (createdDiff !== 0) return createdDiff;
    if (a.sourceVersion !== b.sourceVersion) {
      if (a.sourceVersion === null) return 1;
      if (b.sourceVersion === null) return -1;
      if (b.sourceVersion > a.sourceVersion) return 1;
      if (b.sourceVersion < a.sourceVersion) return -1;
    }
    const seqA = this.snapshotInsertionOrder.get(this.key(a.workspaceId, a.id)) ?? 0;
    const seqB = this.snapshotInsertionOrder.get(this.key(b.workspaceId, b.id)) ?? 0;
    return seqB - seqA;
  }

  getBackendType(): 'memory' {
    return 'memory';
  }

  async checkProtectionSchemaReadiness(): Promise<ProtectionSchemaReadinessResult> {
    return {
      isReady: true,
      migrationId: PROTECTION_FK_FIX_MIGRATION_FILE,
      migrationApplied: true,
      checksumVerified: true,
      missingTables: [],
      appliedMigrations: [...PROTECTION_REQUIRED_MIGRATIONS],
      pendingMigrations: [],
    };
  }

  async createSnapshot(input: CreateProductSnapshotInput): Promise<CreateSnapshotResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const variantId = input.variantId ?? null;
    const sourceVersion = input.sourceVersion ?? null;

    if (sourceVersion !== null) {
      for (const existing of this.snapshots.values()) {
        if (
          existing.workspaceId === workspaceId &&
          existing.storeId === storeId &&
          existing.productId === input.productId &&
          existing.variantId === variantId &&
          existing.contentHash === input.contentHash &&
          existing.sourceVersion === sourceVersion
        ) {
          return { snapshot: clone(existing), deduplicated: true };
        }
      }
    }

    const latest = await this.getLatestSnapshot(workspaceId, storeId, input.productId, variantId);
    if (latest && latest.contentHash === input.contentHash) {
      return { snapshot: clone(latest), deduplicated: true };
    }

    const now = new Date().toISOString();
    const record: ProductSnapshotRecord = {
      id: input.id?.trim() || generateProtectionId('snap'),
      workspaceId,
      storeId,
      entityType: input.entityType ?? (variantId ? 'variant' : 'product'),
      productId: input.productId,
      variantId,
      source: input.source,
      sourceVersion,
      snapshotData: clone(input.snapshotData),
      contentHash: input.contentHash,
      capturedAt: normalizeIsoTimestamp(input.capturedAt),
      createdAt: now,
    };

    const snapKey = this.key(workspaceId, record.id);
    this.snapshots.set(snapKey, record);
    this.snapshotInsertionOrder.set(snapKey, ++this.snapshotSequence);
    return { snapshot: clone(record), deduplicated: false };
  }

  async getLatestSnapshot(
    workspaceId: string,
    storeId: string,
    productId: string,
    variantId?: string | null
  ): Promise<ProductSnapshotRecord | null> {
    const tenant = assertValidTenantContext(workspaceId, storeId);
    const targetVariant = variantId ?? null;
    const matches = Array.from(this.snapshots.values())
      .filter(
        (s) =>
          s.workspaceId === tenant.workspaceId &&
          s.storeId === tenant.storeId &&
          s.productId === productId &&
          s.variantId === targetVariant
      )
      .sort((a, b) => this.compareSnapshotsDesc(a, b));
    return matches.length > 0 ? clone(matches[0]) : null;
  }

  async getSnapshots(
    workspaceId: string,
    options: SnapshotQueryOptions = {}
  ): Promise<ProductSnapshotRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit);
    const offset = clampQueryOffset(options.offset);

    return Array.from(this.snapshots.values())
      .filter((s) => {
        if (s.workspaceId !== ws) return false;
        if (options.storeId && s.storeId !== options.storeId) return false;
        if (options.productId && s.productId !== options.productId) return false;
        if (options.variantId !== undefined && s.variantId !== options.variantId) return false;
        if (options.entityType && s.entityType !== options.entityType) return false;
        if (options.source && s.source !== options.source) return false;
        if (!inRange(s.capturedAt, options.since, options.until)) return false;
        return true;
      })
      .sort((a, b) => this.compareSnapshotsDesc(a, b))
      .slice(offset, offset + limit)
      .map(clone);
  }

  async createChangeEvent(input: CreateCatalogChangeEventInput): Promise<CreateChangeEventResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);

    for (const existing of this.changeEvents.values()) {
      if (existing.workspaceId === workspaceId && existing.eventId === input.eventId) {
        return { event: clone(existing), duplicate: true };
      }
    }

    // Mirror composite FK ownership checks for snapshot references
    if (input.previousSnapshotId && !this.snapshots.has(this.key(workspaceId, input.previousSnapshotId))) {
      throw new ProtectionStoreError(
        'TENANT_ISOLATION_VIOLATION',
        `previousSnapshotId "${input.previousSnapshotId}" does not exist in workspace "${workspaceId}".`
      );
    }
    if (input.currentSnapshotId && !this.snapshots.has(this.key(workspaceId, input.currentSnapshotId))) {
      throw new ProtectionStoreError(
        'TENANT_ISOLATION_VIOLATION',
        `currentSnapshotId "${input.currentSnapshotId}" does not exist in workspace "${workspaceId}".`
      );
    }

    const now = new Date().toISOString();
    const record: CatalogChangeEventRecord = {
      id: input.id?.trim() || generateProtectionId('chg'),
      workspaceId,
      storeId,
      eventId: input.eventId,
      productId: input.productId,
      variantId: input.variantId ?? null,
      changeType: input.changeType,
      fieldPath: input.fieldPath ?? null,
      previousValue: clone(input.previousValue),
      currentValue: clone(input.currentValue),
      previousAvailability: input.previousAvailability ?? 'present',
      currentAvailability: input.currentAvailability ?? 'present',
      source: input.source,
      sourceEventRef: input.sourceEventRef ?? null,
      previousSnapshotId: input.previousSnapshotId ?? null,
      currentSnapshotId: input.currentSnapshotId ?? null,
      detectedAt: normalizeIsoTimestamp(input.detectedAt),
      createdAt: now,
    };

    this.changeEvents.set(this.key(workspaceId, record.id), record);
    return { event: clone(record), duplicate: false };
  }

  async getChangeEvents(
    workspaceId: string,
    options: ChangeEventQueryOptions = {}
  ): Promise<CatalogChangeEventRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit);
    const offset = clampQueryOffset(options.offset);

    return Array.from(this.changeEvents.values())
      .filter((e) => {
        if (e.workspaceId !== ws) return false;
        if (options.storeId && e.storeId !== options.storeId) return false;
        if (options.productId && e.productId !== options.productId) return false;
        if (options.variantId !== undefined && e.variantId !== options.variantId) return false;
        if (options.changeType && e.changeType !== options.changeType) return false;
        if (options.source && e.source !== options.source) return false;
        if (!inRange(e.detectedAt, options.since, options.until)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime())
      .slice(offset, offset + limit)
      .map(clone);
  }

  async createVerificationRun(
    input: CreateVerificationRunInput
  ): Promise<CreateVerificationRunResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const idempotencyKey = input.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      for (const existing of this.verificationRuns.values()) {
        if (existing.workspaceId === workspaceId && existing.idempotencyKey === idempotencyKey) {
          return { verification: clone(existing), duplicate: true };
        }
      }
    }

    const now = new Date().toISOString();
    const record: StorefrontVerificationRunRecord = {
      id: input.id?.trim() || generateProtectionId('verif'),
      workspaceId,
      storeId,
      idempotencyKey,
      productId: input.productId,
      variantId: input.variantId ?? null,
      verificationType: input.verificationType,
      targetUrl: input.targetUrl ?? null,
      finalUrl: input.finalUrl ?? null,
      httpStatus: input.httpStatus ?? null,
      fetchStatus: input.fetchStatus ?? null,
      expectedValue: clone(input.expectedValue),
      actualValue: clone(input.actualValue),
      mismatchType: input.mismatchType ?? 'none',
      verificationStatus: input.verificationStatus,
      evidence: clone(input.evidence),
      checkedAt: normalizeIsoTimestamp(input.checkedAt),
      createdAt: now,
    };

    this.verificationRuns.set(this.key(workspaceId, record.id), record);
    return { verification: clone(record), duplicate: false };
  }

  async getVerificationRunById(
    workspaceId: string,
    verificationRunId: string
  ): Promise<StorefrontVerificationRunRecord | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const found = this.verificationRuns.get(this.key(ws, verificationRunId));
    return found && found.workspaceId === ws ? clone(found) : null;
  }

  async getVerificationRuns(
    workspaceId: string,
    options: VerificationRunQueryOptions = {}
  ): Promise<StorefrontVerificationRunRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit);
    const offset = clampQueryOffset(options.offset);

    return Array.from(this.verificationRuns.values())
      .filter((v) => {
        if (v.workspaceId !== ws) return false;
        if (options.storeId && v.storeId !== options.storeId) return false;
        if (options.productId && v.productId !== options.productId) return false;
        if (options.variantId !== undefined && v.variantId !== options.variantId) return false;
        if (options.verificationType && v.verificationType !== options.verificationType) return false;
        if (options.verificationStatus && v.verificationStatus !== options.verificationStatus) return false;
        if (options.mismatchType && v.mismatchType !== options.mismatchType) return false;
        if (!inRange(v.checkedAt, options.since, options.until)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.checkedAt).getTime() - new Date(a.checkedAt).getTime())
      .slice(offset, offset + limit)
      .map(clone);
  }

  async createRiskIssue(input: CreateRiskIssueInput): Promise<CreateRiskIssueResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const dedupKey = input.dedupKey?.trim() || null;
    const priorityScore = assertValidPriorityScore(input.priorityScore);
    const financialImpact = normalizeAndValidateFinancialImpact(input.financialImpact);
    const status = input.status ?? 'open';

    if (dedupKey && status !== 'resolved') {
      for (const existing of this.riskIssues.values()) {
        if (
          existing.workspaceId === workspaceId &&
          existing.dedupKey === dedupKey &&
          existing.status !== 'resolved'
        ) {
          return { issue: clone(existing), duplicate: true };
        }
      }
    }

    const now = new Date().toISOString();
    const detectedAt = normalizeIsoTimestamp(input.detectedAt);
    const record: RiskIssueRecord = {
      id: input.id?.trim() || generateProtectionId('risk'),
      workspaceId,
      storeId,
      dedupKey,
      productId: input.productId ?? null,
      variantId: input.variantId ?? null,
      issueType: input.issueType,
      severity: input.severity,
      priorityScore,
      priorityReason: input.priorityReason,
      evidenceReferences: clone(input.evidenceReferences ?? []),
      recommendations: clone(input.recommendations ?? []),
      financialImpact: clone(financialImpact),
      status,
      detectedAt,
      lastSeenAt: normalizeIsoTimestamp(input.lastSeenAt ?? detectedAt),
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.riskIssues.set(this.key(workspaceId, record.id), record);
    return { issue: clone(record), duplicate: false };
  }

  async getRiskIssueById(workspaceId: string, issueId: string): Promise<RiskIssueRecord | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const found = this.riskIssues.get(this.key(ws, issueId));
    return found && found.workspaceId === ws ? clone(found) : null;
  }

  private matchesRiskIssueFilter(
    r: RiskIssueRecord,
    workspaceId: string,
    options: RiskIssueQueryOptions
  ): boolean {
    if (r.workspaceId !== workspaceId) return false;
    if (options.storeId && r.storeId !== options.storeId) return false;
    if (options.productId !== undefined && r.productId !== options.productId) return false;
    if (options.variantId !== undefined && r.variantId !== options.variantId) return false;
    if (options.issueType && r.issueType !== options.issueType) return false;
    if (options.severity && r.severity !== options.severity) return false;
    if (options.status && r.status !== options.status) return false;
    if (!inRange(r.detectedAt, options.since, options.until)) return false;
    return true;
  }

  private sortRiskIssues(
    items: RiskIssueRecord[],
    sortBy: RiskIssueSortField = 'priority_score',
    sortOrder: RiskIssueSortOrder = 'desc'
  ): RiskIssueRecord[] {
    const dir = sortOrder === 'asc' ? 1 : -1;
    return items.sort((a, b) => {
      let diff = 0;
      if (sortBy === 'priority_score') {
        diff = a.priorityScore - b.priorityScore;
      } else if (sortBy === 'updated_at') {
        diff = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
      } else {
        diff = new Date(a.detectedAt).getTime() - new Date(b.detectedAt).getTime();
      }
      if (diff !== 0) return diff * dir;
      const detectedDiff = new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime();
      if (detectedDiff !== 0) return detectedDiff;
      return b.id.localeCompare(a.id);
    });
  }

  async getRiskIssues(
    workspaceId: string,
    options: RiskIssueQueryOptions = {}
  ): Promise<RiskIssueRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit);
    const offset = clampQueryOffset(options.offset);

    return this.sortRiskIssues(
      Array.from(this.riskIssues.values()).filter((r) => this.matchesRiskIssueFilter(r, ws, options)),
      'priority_score',
      'desc'
    )
      .slice(offset, offset + limit)
      .map(clone);
  }

  async getRiskIssueSummary(workspaceId: string, storeId?: string): Promise<RiskIssueSummaryCounts> {
    const ws = assertValidWorkspaceId(workspaceId);
    const summary: RiskIssueSummaryCounts = {
      totalActive: 0,
      criticalActive: 0,
      highActive: 0,
      mediumActive: 0,
      lowActive: 0,
      resolvedCount: 0,
      openCount: 0,
      acknowledgedCount: 0,
      inProgressCount: 0,
      verificationFailedCount: 0,
      reopenedCount: 0,
      totalCount: 0,
    };

    for (const r of this.riskIssues.values()) {
      if (r.workspaceId !== ws) continue;
      if (storeId && r.storeId !== storeId) continue;
      summary.totalCount += 1;

      if (r.status === 'resolved') {
        summary.resolvedCount += 1;
      } else {
        summary.totalActive += 1;
        if (r.severity === 'critical') summary.criticalActive += 1;
        else if (r.severity === 'high') summary.highActive += 1;
        else if (r.severity === 'medium') summary.mediumActive += 1;
        else if (r.severity === 'low') summary.lowActive += 1;
      }

      if (r.status === 'open') summary.openCount += 1;
      else if (r.status === 'acknowledged') summary.acknowledgedCount += 1;
      else if (r.status === 'in_progress') summary.inProgressCount += 1;
      else if (r.status === 'verification_failed') summary.verificationFailedCount += 1;
      else if (r.status === 'reopened') summary.reopenedCount += 1;
    }

    return summary;
  }

  async queryRiskIssues(
    workspaceId: string,
    options: RiskIssueListQueryOptions = {}
  ): Promise<RiskIssueListResult> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit, 25, 100);
    const offset = clampQueryOffset(options.offset);
    const sortBy: RiskIssueSortField = options.sortBy ?? 'priority_score';
    const sortOrder: RiskIssueSortOrder = options.sortOrder ?? 'desc';

    const matched = this.sortRiskIssues(
      Array.from(this.riskIssues.values()).filter((r) => this.matchesRiskIssueFilter(r, ws, options)),
      sortBy,
      sortOrder
    );
    const summary = await this.getRiskIssueSummary(ws, options.storeId);

    return {
      items: matched.slice(offset, offset + limit).map(clone),
      total: matched.length,
      summary,
    };
  }

  async updateRiskIssueStatus(
    workspaceId: string,
    issueId: string,
    status: RecoveryStatus,
    options: {
      resolvedAt?: string | null;
      hasVerificationEvidence?: boolean;
      expectedStatus?: RecoveryStatus;
    } = {}
  ): Promise<RiskIssueRecord> {
    const ws = assertValidWorkspaceId(workspaceId);
    if (status === 'resolved' && options.hasVerificationEvidence !== true) {
      throw new ProtectionStoreError(
        'RECOVERY_EVIDENCE_REQUIRED',
        'Risk issue cannot be marked "resolved" without verified evidence.'
      );
    }

    const existing = this.riskIssues.get(this.key(ws, issueId));
    if (!existing || existing.workspaceId !== ws) {
      throw new ProtectionStoreError('RECORD_NOT_FOUND', `Risk issue "${issueId}" not found in workspace.`);
    }

    if (options.expectedStatus !== undefined && existing.status !== options.expectedStatus) {
      throw new ProtectionStoreError(
        'INVALID_RECOVERY_TRANSITION',
        `Risk issue status changed concurrently (expected "${options.expectedStatus}", current "${existing.status}").`,
        409
      );
    }

    const updated: RiskIssueRecord = {
      ...existing,
      status,
      resolvedAt: status === 'resolved' ? normalizeIsoTimestamp(options.resolvedAt) : null,
      updatedAt: new Date().toISOString(),
    };
    this.riskIssues.set(this.key(ws, issueId), updated);
    return clone(updated);
  }

  async createAlert(input: CreateMerchantAlertInput): Promise<CreateAlertResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    const dedupKey = input.dedupKey?.trim() || null;

    if (input.issueId && !this.riskIssues.has(this.key(workspaceId, input.issueId))) {
      throw new ProtectionStoreError(
        'TENANT_ISOLATION_VIOLATION',
        `issueId "${input.issueId}" does not exist in workspace "${workspaceId}".`
      );
    }

    if (dedupKey) {
      for (const existing of this.alerts.values()) {
        if (existing.workspaceId === workspaceId && existing.dedupKey === dedupKey) {
          return { alert: clone(existing), duplicate: true };
        }
      }
    }

    const now = new Date().toISOString();
    const record: MerchantAlertRecord = {
      id: input.id?.trim() || generateProtectionId('alt'),
      workspaceId,
      storeId,
      issueId: input.issueId ?? null,
      dedupKey,
      alertType: input.alertType,
      severity: input.severity,
      title: input.title,
      summary: input.summary,
      status: input.status ?? 'open',
      deliveryStatus: input.deliveryStatus ?? 'pending',
      acknowledgedByUserId: null,
      acknowledgedAt: null,
      metadata: clone(input.metadata ?? {}),
      createdAt: now,
      updatedAt: now,
    };

    this.alerts.set(this.key(workspaceId, record.id), record);
    return { alert: clone(record), duplicate: false };
  }

  async getAlertById(workspaceId: string, alertId: string): Promise<MerchantAlertRecord | null> {
    const ws = assertValidWorkspaceId(workspaceId);
    const found = this.alerts.get(this.key(ws, alertId));
    return found && found.workspaceId === ws ? clone(found) : null;
  }

  async getAlertHistory(
    workspaceId: string,
    options: AlertQueryOptions = {}
  ): Promise<MerchantAlertRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit);
    const offset = clampQueryOffset(options.offset);

    return Array.from(this.alerts.values())
      .filter((a) => {
        if (a.workspaceId !== ws) return false;
        if (options.storeId && a.storeId !== options.storeId) return false;
        if (options.issueId !== undefined && a.issueId !== options.issueId) return false;
        if (options.alertType && a.alertType !== options.alertType) return false;
        if (options.severity && a.severity !== options.severity) return false;
        if (options.status && a.status !== options.status) return false;
        if (options.deliveryStatus && a.deliveryStatus !== options.deliveryStatus) return false;
        if (!inRange(a.createdAt, options.since, options.until)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(offset, offset + limit)
      .map(clone);
  }

  async acknowledgeAlert(
    workspaceId: string,
    alertId: string,
    userId: string
  ): Promise<MerchantAlertRecord> {
    const ws = assertValidWorkspaceId(workspaceId);
    const existing = this.alerts.get(this.key(ws, alertId));
    if (!existing || existing.workspaceId !== ws) {
      throw new ProtectionStoreError('RECORD_NOT_FOUND', `Alert "${alertId}" not found in workspace.`);
    }

    const now = new Date().toISOString();
    const updated: MerchantAlertRecord = {
      ...existing,
      status: 'acknowledged',
      acknowledgedByUserId: userId,
      acknowledgedAt: now,
      updatedAt: now,
    };
    this.alerts.set(this.key(ws, alertId), updated);
    return clone(updated);
  }

  async recordAlertDeliveryAttempt(
    input: RecordAlertDeliveryAttemptInput
  ): Promise<AlertDeliveryAttemptRecord> {
    const ws = assertValidWorkspaceId(input.workspaceId);
    const alert = this.alerts.get(this.key(ws, input.alertId));
    if (!alert || alert.workspaceId !== ws) {
      throw new ProtectionStoreError('RECORD_NOT_FOUND', `Alert "${input.alertId}" not found in workspace.`);
    }

    const existingAttempts = Array.from(this.alertDeliveryAttempts.values()).filter(
      (d) => d.workspaceId === ws && d.alertId === input.alertId && d.channel === input.channel
    );
    const maxAttempt = existingAttempts.reduce((m, d) => Math.max(m, d.attemptNumber), 0);
    const attemptNumber = input.attemptNumber ?? maxAttempt + 1;

    if (existingAttempts.some((d) => d.attemptNumber === attemptNumber)) {
      throw new ProtectionStoreError(
        'DUPLICATE_EVENT',
        `Delivery attempt ${attemptNumber} already recorded for alert "${input.alertId}" on channel "${input.channel}".`
      );
    }

    const now = new Date().toISOString();
    const record: AlertDeliveryAttemptRecord = {
      id: input.id?.trim() || generateProtectionId('adlv'),
      workspaceId: ws,
      alertId: input.alertId,
      channel: input.channel,
      providerName: input.providerName,
      attemptNumber,
      deliveryStatus: input.deliveryStatus,
      providerMessageId: input.providerMessageId ?? null,
      providerResponseEvidence: input.providerResponseEvidence ? clone(input.providerResponseEvidence) : null,
      errorMessage: input.errorMessage ?? null,
      nextRetryAt: input.nextRetryAt ? normalizeIsoTimestamp(input.nextRetryAt) : null,
      attemptedAt: normalizeIsoTimestamp(input.attemptedAt),
      createdAt: now,
    };

    this.alertDeliveryAttempts.set(this.key(ws, record.id), record);
    this.alerts.set(this.key(ws, input.alertId), {
      ...alert,
      deliveryStatus: input.deliveryStatus,
      updatedAt: now,
    });
    return clone(record);
  }

  async getAlertDeliveryAttempts(
    workspaceId: string,
    alertId: string
  ): Promise<AlertDeliveryAttemptRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    return Array.from(this.alertDeliveryAttempts.values())
      .filter((d) => d.workspaceId === ws && d.alertId === alertId)
      .sort((a, b) => {
        const tDiff = new Date(b.attemptedAt).getTime() - new Date(a.attemptedAt).getTime();
        if (tDiff !== 0) return tDiff;
        return b.attemptNumber - a.attemptNumber;
      })
      .map(clone);
  }

  async createRecoveryEvent(
    input: CreateRecoveryEventInput
  ): Promise<CreateRecoveryEventResult> {
    const { workspaceId, storeId } = assertValidTenantContext(input.workspaceId, input.storeId);
    assertRecoveryResolutionEvidence(input.recoveryStatus, input.verificationEvidence);

    if (!this.riskIssues.has(this.key(workspaceId, input.issueId))) {
      throw new ProtectionStoreError(
        'TENANT_ISOLATION_VIOLATION',
        `issueId "${input.issueId}" does not exist in workspace "${workspaceId}".`
      );
    }

    if (input.verificationRunId && !this.verificationRuns.has(this.key(workspaceId, input.verificationRunId))) {
      throw new ProtectionStoreError(
        'TENANT_ISOLATION_VIOLATION',
        `verificationRunId "${input.verificationRunId}" does not exist in workspace "${workspaceId}".`
      );
    }

    const idempotencyKey = input.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      for (const existing of this.recoveryEvents.values()) {
        if (existing.workspaceId === workspaceId && existing.idempotencyKey === idempotencyKey) {
          return { event: clone(existing), duplicate: true };
        }
      }
    }

    const now = new Date().toISOString();
    const record: RecoveryWorkflowEventRecord = {
      id: input.id?.trim() || generateProtectionId('rec'),
      workspaceId,
      storeId,
      issueId: input.issueId,
      idempotencyKey,
      previousStatus: input.previousStatus ?? null,
      recoveryStatus: input.recoveryStatus,
      stage: input.stage,
      actorUserId: input.actorUserId ?? null,
      actorType: input.actorType ?? 'system',
      verificationRunId: input.verificationRunId ?? null,
      verificationEvidence: input.verificationEvidence ? clone(input.verificationEvidence) : null,
      note: input.note ?? null,
      resolvedAt:
        input.recoveryStatus === 'resolved'
          ? normalizeIsoTimestamp(input.resolvedAt)
          : input.resolvedAt
          ? normalizeIsoTimestamp(input.resolvedAt)
          : null,
      createdAt: now,
    };

    this.recoveryEvents.set(this.key(workspaceId, record.id), record);
    return { event: clone(record), duplicate: false };
  }

  async getRecoveryHistory(
    workspaceId: string,
    options: RecoveryHistoryQueryOptions = {}
  ): Promise<RecoveryWorkflowEventRecord[]> {
    const ws = assertValidWorkspaceId(workspaceId);
    const limit = clampQueryLimit(options.limit);
    const offset = clampQueryOffset(options.offset);

    return Array.from(this.recoveryEvents.values())
      .filter((r) => {
        if (r.workspaceId !== ws) return false;
        if (options.storeId && r.storeId !== options.storeId) return false;
        if (options.issueId && r.issueId !== options.issueId) return false;
        if (options.recoveryStatus && r.recoveryStatus !== options.recoveryStatus) return false;
        if (options.stage && r.stage !== options.stage) return false;
        if (!inRange(r.createdAt, options.since, options.until)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(offset, offset + limit)
      .map(clone);
  }
}
