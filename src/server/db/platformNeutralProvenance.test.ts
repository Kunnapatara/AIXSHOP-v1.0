import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryRepository } from './memoryRepository';
import { PostgresRepository } from './postgresRepository';
import {
  buildTrustedGtinVerificationContext,
  inspectAndSanitizeClientCatalogPut,
  ProtectedVerificationFieldError,
  sanitizeAndValidateImportCandidates,
} from '../security/catalogSanitizer';
import { ProductProvenanceRecord } from '../../types';
import { StoragePayloadV1 } from '../../domain/storage/storageTypes';

describe('Phase 1 Workstream A — Platform-Neutral Provenance & Migration 020', () => {
  it('verifies migration 020 DDL structure and confirms migrations 001–019 exist intact', () => {
    const migrationsDir = path.resolve(process.cwd(), 'src/server/db/migrations');
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    assert.ok(files.length >= 20, `Expected at least 20 migrations, found ${files.length}`);
    for (let i = 1; i <= 19; i++) {
      const prefix = String(i).padStart(3, '0') + '_';
      assert.ok(
        files.some((f) => f.startsWith(prefix)),
        `Migration ${prefix} must remain present`
      );
    }
    const m20File = files.find((f) => f.startsWith('020_'));
    assert.equal(m20File, '020_platform_neutral_provenance.sql');

    const sql = fs.readFileSync(path.join(migrationsDir, m20File!), 'utf8');
    assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS product_provenance'));
    assert.ok(sql.includes('PRIMARY KEY (workspace_id, product_id)'));
    assert.ok(sql.includes('is_virtual BOOLEAN NOT NULL DEFAULT FALSE'));
    assert.ok(sql.includes('is_downloadable BOOLEAN NOT NULL DEFAULT FALSE'));
    assert.ok(sql.includes('gtin_exempt BOOLEAN NOT NULL DEFAULT FALSE'));
    assert.ok(sql.includes('FROM shopify_product_provenance'));
    assert.ok(sql.includes('ON CONFLICT (workspace_id, product_id) DO NOTHING'));

    const ciWorkflowPath = path.resolve(process.cwd(), '.github/workflows/ci.yml');
    const ciWorkflow = fs.readFileSync(ciWorkflowPath, 'utf8');
    assert.ok(
      ciWorkflow.includes('name: Apply PostgreSQL migrations'),
      'CI workflow must contain the Apply PostgreSQL migrations step'
    );
    assert.ok(
      ciWorkflow.includes('EXPECTED_MIGRATION_COUNT'),
      'CI workflow must compute EXPECTED_MIGRATION_COUNT dynamically from migrations directory'
    );
    for (const staleLabel of [
      'Apply PostgreSQL migrations 001-021',
      'Apply PostgreSQL migrations 001-020',
      'Apply PostgreSQL migrations 001-019',
    ]) {
      assert.equal(
        ciWorkflow.includes(staleLabel),
        false,
        `CI workflow must not carry stale "${staleLabel}" migration step label`
      );
    }
  });

  it('supports MemoryRepository product_provenance CRUD, Shopify mirroring, pruning, audit loading, and webhook rollback', async () => {
    const repo = new MemoryRepository();
    await repo.createUser({
      id: 'user_np_1',
      email: 'np1@example.com',
      passwordHash: 'hash_unused',
      fullName: 'NP Test User',
    });
    const { workspace } = await repo.createWorkspace(
      { id: 'ws_np_1', name: 'Neutral Prov Shop', slug: 'neutral-prov-shop' },
      'user_np_1'
    );

    const readiness = await repo.checkSchemaReadiness();
    assert.equal(readiness.isReady, true);
    assert.ok(readiness.details?.checkedTables.includes('product_provenance'));
    assert.ok(readiness.details?.appliedMigrations.includes('020_platform_neutral_provenance.sql'));

    // Mirroring from Shopify provenance
    await repo.upsertShopifyProductProvenance({
      workspaceId: workspace.id,
      productId: 'prod_s_gift',
      shopDomain: 'neutral.myshopify.com',
      shopifyProductId: '777',
      shopifyGid: 'gid://shopify/Product/777',
      isGiftCard: true,
      sourceType: 'shopify_graphql_admin_api',
      verifiedAt: '2026-11-10T00:00:00Z',
    });

    const mirrored = await repo.getProductProvenance(workspace.id);
    assert.equal(mirrored.length, 1);
    assert.equal(mirrored[0].platform, 'shopify');
    assert.equal(mirrored[0].gtinExempt, true);

    // Direct WooCommerce virtual/downloadable provenance
    const wooProv: ProductProvenanceRecord = {
      workspaceId: workspace.id,
      productId: 'prod_wc_ebook',
      platform: 'woocommerce',
      sourceClassification: 'woocommerce_api',
      externalProductId: 'wc_99',
      isGiftCard: false,
      isVirtual: true,
      isDownloadable: true,
      gtinExempt: true,
      gtinExemptReason: 'WooCommerce Virtual Downloadable',
      verifiedAt: '2026-11-10T00:00:00Z',
    };
    await repo.upsertProductProvenance(wooProv);

    const catalog: StoragePayloadV1 = {
      products: [
        {
          id: 'prod_wc_ebook',
          title: 'Downloadable Knitting Pattern PDF',
          brand: 'Craft Studio',
          category: 'Digital Goods',
          description: 'Instant digital PDF pattern with printable instructions.',
          image: 'https://example.com/pdf.jpg',
          status: 'active',
          completenessScore: 80,
          evidenceCoverageScore: 0,
          externalDiscoveryStatus: 'observed_in_sample',
          sourceClassification: 'woocommerce_api',
          attributes: { sourceProductId: 'wc_99' },
          variants: [
            { id: 'v_ebook', sku: 'PDF-01', title: 'PDF', barcode: '', price: 12, inventoryCount: 99, attributes: {} },
          ],
          offers: [],
          evidenceDocuments: [],
          findingsCount: 0,
          lastAudited: '',
        },
      ],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: {
        name: 'Neutral Prov Shop',
        domain: 'example.com',
        currency: 'USD',
        skuCount: 1,
        catalogCompletenessAvg: 80,
        truthBoundaryStrictness: 'standard',
        tier: 'Free Audit',
        connectors: [],
      },
    };

    await repo.saveWorkspaceCatalog(workspace.id, catalog);
    // prod_s_gift was not in catalog.products so it must have been pruned
    const afterPrune = await repo.getProductProvenance(workspace.id);
    assert.equal(afterPrune.length, 1);
    assert.equal(afterPrune[0].productId, 'prod_wc_ebook');

    // Audit loads neutral provenance and grants GTIN exemption to verified virtual/downloadable item
    const auditOut = await repo.executeWorkspaceAudit(workspace.id);
    const gtinFinding = auditOut.catalog.findings.find(
      (f) => f.productId === 'prod_wc_ebook' && f.ruleCode === 'RULE_VARIANT_GTIN_CHECK_DIGIT'
    );
    assert.equal(gtinFinding, undefined, 'executeWorkspaceAudit must respect neutral product_provenance');

    // Rollback in commitShopifyWebhookMutationAtomic restores productProvenance
    const nowIso = new Date().toISOString();
    await repo.claimShopifyWebhookEvent(
      {
        id: 'wh_evt_1',
        workspaceId: workspace.id,
        shopDomain: 'neutral.myshopify.com',
        eventId: 'evt_rollback_1',
        topic: 'products/update',
        deliveryId: 'del_1',
        payload: {},
        status: 'processing',
        retryCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      { leaseOwner: 'worker_1', leaseDurationMs: 30_000 }
    );

    await assert.rejects(
      () =>
        repo.commitShopifyWebhookMutationAtomic({
          workspaceId: workspace.id,
          shopDomain: 'neutral.myshopify.com',
          topic: 'products/update',
          eventId: 'evt_rollback_1',
          leaseOwner: 'worker_1',
          defaultWebhookStatus: 'processed',
          applyMutation: async () => {
            await repo.upsertProductProvenance({
              ...wooProv,
              productId: 'prod_transient_should_rollback',
            });
            throw new Error('simulated_webhook_failure');
          },
        }),
      /simulated_webhook_failure/
    );

    const afterRollback = await repo.getProductProvenance(workspace.id);
    assert.equal(afterRollback.some((p) => p.productId === 'prod_transient_should_rollback'), false);
    assert.equal(afterRollback.length, 1);

    await repo.deleteProductProvenance(workspace.id, 'prod_wc_ebook');
    assert.equal((await repo.getProductProvenance(workspace.id)).length, 0);
  });

  it('verifies PostgresRepository queries for product_provenance (mock pool)', async () => {
    const queries: Array<{ sql: string; params?: any[] }> = [];
    const mockClient = {
      query: async (sql: string, params?: any[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM product_provenance')) {
          return {
            rows: [
              {
                workspaceId: 'ws_pg',
                productId: 'prod_1',
                platform: 'woocommerce',
                sourceClassification: 'woocommerce_api',
                externalProductId: 'wc_10',
                externalUpdatedAt: null,
                isGiftCard: false,
                isVirtual: true,
                isDownloadable: true,
                gtinExempt: true,
                gtinExemptReason: 'Digital',
                metadata: {},
                verifiedAt: '2026-11-10T00:00:00.000Z',
                createdAt: '2026-11-10T00:00:00.000Z',
                updatedAt: '2026-11-10T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool: any = {
      connect: async () => mockClient,
      query: mockClient.query,
    };

    const pgRepo = new PostgresRepository(mockPool);
    await pgRepo.upsertProductProvenance({
      workspaceId: 'ws_pg',
      productId: 'prod_1',
      platform: 'woocommerce',
      sourceClassification: 'woocommerce_api',
      isGiftCard: false,
      isVirtual: true,
      isDownloadable: true,
      gtinExempt: true,
      verifiedAt: '2026-11-10T00:00:00.000Z',
    });
    const loaded = await pgRepo.getProductProvenance('ws_pg');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].platform, 'woocommerce');
    assert.equal(loaded[0].gtinExempt, true);

    await pgRepo.deleteProductProvenance('ws_pg', 'prod_1');
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO product_provenance')));
    assert.ok(queries.some((q) => q.sql.includes('DELETE FROM product_provenance')));
  });

  it('blocks client spoofing of woocommerce_api and protected GTIN exemption fields while supporting csv_import', () => {
    const forgedPayload: StoragePayloadV1 = {
      products: [
        {
          id: 'p_spoof',
          title: 'Spoofed Digital Item',
          brand: 'Test',
          category: 'Digital Goods',
          description: 'Attempted spoofing of server-only provenance.',
          image: 'https://example.com/a.jpg',
          status: 'active',
          completenessScore: 50,
          evidenceCoverageScore: 0,
          externalDiscoveryStatus: 'observed_in_sample',
          sourceClassification: 'woocommerce_api',
          attributes: {},
          variants: [{ id: 'v1', sku: 'S1', title: 'Default', barcode: '', price: 10, inventoryCount: 1, attributes: {} }],
          offers: [],
          evidenceDocuments: [],
          findingsCount: 0,
          lastAudited: '',
        },
      ],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: {
        name: 'Store',
        domain: 'example.com',
        currency: 'USD',
        skuCount: 1,
        catalogCompletenessAvg: 50,
        truthBoundaryStrictness: 'standard',
        tier: 'Free Audit',
        connectors: [],
      },
    };

    assert.throws(
      () => inspectAndSanitizeClientCatalogPut('ws_sec', forgedPayload, null, [], { rejectOnTampering: true }),
      ProtectedVerificationFieldError
    );

    assert.throws(
      () =>
        sanitizeAndValidateImportCandidates('ws_sec', [
          {
            id: 'cand_forged_1',
            title: 'Forged Candidate',
            brand: 'Brand',
            category: 'Digital Goods',
            description: 'Valid length description here',
            image: 'https://example.com/a.jpg',
            status: 'active',
            completenessScore: 50,
            evidenceCoverageScore: 0,
            externalDiscoveryStatus: 'observed_in_sample',
            attributes: {},
            variants: [{ id: 'v_f', sku: 'SKU-F', title: 'Default', barcode: '', price: 10, inventoryCount: 1, attributes: {} }],
            offers: [],
            evidenceDocuments: [],
            findingsCount: 0,
            lastAudited: '',
            sourceClassification: 'woocommerce_api',
          },
        ]),
      ProtectedVerificationFieldError
    );

    const sanitizedCandidates = sanitizeAndValidateImportCandidates(
      'ws_sec',
      [
        {
          id: 'cand_csv_1',
          title: 'CSV Imported Candle',
          brand: 'Botanical Co',
          category: 'Home Fragrance',
          description: 'Hand-poured soy wax candle imported via spreadsheet.',
          image: 'https://example.com/c.jpg',
          status: 'active',
          completenessScore: 60,
          evidenceCoverageScore: 0,
          externalDiscoveryStatus: 'observed_in_sample',
          variants: [{ id: 'v_csv', sku: 'CSV-1', title: 'Default', barcode: '', price: 24, inventoryCount: 5, attributes: {} }],
          offers: [],
          evidenceDocuments: [],
          findingsCount: 0,
          lastAudited: '',
          sourceClassification: 'csv_import',
          attributes: {
            gtinExemptionVerified: 'true',
          },
        },
      ],
      { rejectOnTampering: false }
    );
    assert.equal(sanitizedCandidates[0].sourceClassification, 'csv_import');
    assert.equal(sanitizedCandidates[0].attributes?.gtinExemptionVerified, undefined);

    // buildTrustedGtinVerificationContext enforces active Shopify connection for mirrored Shopify rows
    const ctxDisconnected = buildTrustedGtinVerificationContext(
      'ws_sec',
      [{ ...forgedPayload.products[0], id: 'p_shop_mirror' }],
      null,
      [],
      [
        {
          workspaceId: 'ws_sec',
          productId: 'p_shop_mirror',
          platform: 'shopify',
          sourceClassification: 'shopify_oauth',
          isGiftCard: true,
          isVirtual: false,
          isDownloadable: false,
          gtinExempt: true,
          metadata: { shopDomain: 'demo.myshopify.com' },
          verifiedAt: '2026-11-10T00:00:00Z',
        },
      ]
    );
    assert.equal(ctxDisconnected.verifiedProvenanceByProductId?.has('p_shop_mirror'), false);
  });

  it('executes real migration runner for 001–020 with checksum tracking, status verification, and atomic rollback on 020 SQL error (mock PG pool)', async () => {
    const { runMigrations, checkMigrationStatus, computeMigrationChecksum } = await import('./migrate');
    const migrationsDir = path.resolve(process.cwd(), 'src/server/db/migrations');
    const allFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    assert.ok(allFiles.includes('020_platform_neutral_provenance.sql'));

    const appliedRows: Array<{ id: string; checksum: string }> = [];
    const executedSql: string[] = [];
    const mockPool: any = {
      connect: async () => ({
        query: async (sql: string, params?: any[]) => {
          executedSql.push(sql);
          if (sql.includes('information_schema.tables')) {
            return { rows: [{ exists: appliedRows.length > 0 }] };
          }
          if (sql.includes('information_schema.columns')) {
            return { rows: [{ column_name: 'checksum' }] };
          }
          if (sql.includes('SELECT id, checksum FROM schema_migrations')) {
            return { rows: [...appliedRows] };
          }
          if (sql.includes('SELECT id FROM schema_migrations')) {
            return { rows: appliedRows.map((r) => ({ id: r.id })) };
          }
          if (sql.includes('INSERT INTO schema_migrations') && params && params.length >= 2) {
            appliedRows.push({ id: String(params[0]), checksum: String(params[1]) });
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('pg_advisory_unlock')) {
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
    };

    const runRes = await runMigrations(mockPool, { migrationsDir });
    assert.ok(runRes.applied.includes('020_platform_neutral_provenance.sql'));
    assert.equal(runRes.applied.length, allFiles.length);
    assert.ok(
      executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS product_provenance')),
      'Migration 020 DDL must execute through runMigrations'
    );

    const statusRes = await checkMigrationStatus(mockPool, { migrationsDir });
    assert.deepEqual(statusRes.pendingMigrations, []);
    assert.deepEqual(statusRes.checksumMismatches, []);
    const sql20 = fs.readFileSync(path.join(migrationsDir, '020_platform_neutral_provenance.sql'), 'utf8');
    const row20 = appliedRows.find((r) => r.id === '020_platform_neutral_provenance.sql');
    assert.equal(row20?.checksum, computeMigrationChecksum(sql20));

    // Verify failure during migration 020 triggers ROLLBACK without recording partial migration
    const pre20Rows = appliedRows.filter((r) => r.id !== '020_platform_neutral_provenance.sql');
    const rollbackSql: string[] = [];
    const fail20Pool: any = {
      connect: async () => ({
        query: async (sql: string) => {
          rollbackSql.push(sql);
          if (sql.includes('SELECT id, checksum FROM schema_migrations')) {
            return { rows: [...pre20Rows] };
          }
          if (sql.includes('CREATE TABLE IF NOT EXISTS product_provenance')) {
            throw new Error('simulated_pg_ddl_error_on_020');
          }
          if (sql.includes('pg_advisory_unlock')) {
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
    };
    await assert.rejects(
      () => runMigrations(fail20Pool, { migrationsDir }),
      /simulated_pg_ddl_error_on_020/
    );
    assert.ok(rollbackSql.includes('ROLLBACK'), 'Failed migration 020 must execute ROLLBACK');
  });

  it('verifies PostgresRepository saveWorkspaceCatalog prunes stale product_provenance and atomic webhook rollback issues ROLLBACK (mock PG pool)', async () => {
    const sqlLog: string[] = [];
    const mockClient = {
      query: async (sql: string) => {
        sqlLog.push(sql);
        if (sql.includes('SELECT id FROM stores WHERE workspace_id')) {
          return { rows: [{ id: 'store_pg_1' }] };
        }
        if (/\bFROM\s+stores\b/i.test(sql) && /\bWHERE\s+workspace_id\b/i.test(sql)) {
          return {
            rows: [
              {
                id: 'store_pg_1',
                name: 'PG Store',
                domain: 'pg.example.com',
                website_url: 'https://pg.example.com',
                currency: 'USD',
                sku_count: 1,
                sku_limit: 25,
                catalog_completeness_avg: 80,
                truth_boundary_strictness: 'standard',
                tier: 'Free Audit',
                connectors_json: [],
                catalog_version: 1,
                shopify_connected: false,
                source_classification: 'manual_import',
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO stores') && sql.includes('RETURNING catalog_version')) {
          return { rows: [{ catalog_version: 2 }] };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    };
    const mockPool: any = {
      connect: async () => mockClient,
      query: mockClient.query,
    };

    const pgRepo = new PostgresRepository(mockPool);
    await pgRepo.saveWorkspaceCatalog('ws_pg_prune', {
      products: [
        {
          id: 'p_keep_only',
          title: 'Kept Product',
          brand: 'Brand',
          category: 'Home',
          description: 'Clean stoneware item retained in catalog.',
          image: 'https://example.com/a.jpg',
          status: 'active',
          completenessScore: 80,
          evidenceCoverageScore: 0,
          externalDiscoveryStatus: 'observed_in_sample',
          attributes: {},
          variants: [{ id: 'v1', sku: 'K-1', title: 'Default', barcode: '0850029381044', price: 25, inventoryCount: 5, attributes: {} }],
          offers: [],
          evidenceDocuments: [],
          findingsCount: 0,
          lastAudited: '',
        },
      ],
      variants: [],
      offers: [],
      findings: [],
      actions: [],
      evidence: [],
      storeProfile: {
        name: 'PG Store',
        domain: 'pg.example.com',
        currency: 'USD',
        skuCount: 1,
        catalogCompletenessAvg: 80,
        truthBoundaryStrictness: 'standard',
        tier: 'Free Audit',
        connectors: [],
      },
    }, { expectedVersion: 1 });

    assert.ok(
      sqlLog.some((s) =>
        s.includes('DELETE FROM product_provenance WHERE workspace_id = $1 AND NOT (product_id = ANY($2::text[]))')
      ),
      'saveWorkspaceCatalog must prune removed products from product_provenance in PostgresRepository'
    );

    sqlLog.length = 0;
    await assert.rejects(
      () =>
        pgRepo.commitShopifyWebhookMutationAtomic({
          workspaceId: 'ws_pg_prune',
          shopDomain: 'pg.myshopify.com',
          topic: 'products/update',
          eventId: 'evt_pg_rb',
          leaseOwner: 'worker_pg',
          defaultWebhookStatus: 'processed',
          applyMutation: async () => {
            throw new Error('simulated_pg_webhook_abort');
          },
        }),
      /simulated_pg_webhook_abort/
    );
    assert.ok(sqlLog.includes('BEGIN'));
    assert.ok(sqlLog.includes('ROLLBACK'));
    assert.equal(sqlLog.includes('COMMIT'), false);
  });
});

