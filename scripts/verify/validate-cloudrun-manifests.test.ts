import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseYamlMappingSafely,
  validateCloudRunManifests,
  validateStagingCloudRunManifests,
} from './validate-cloudrun-manifests';

function copyCloudRunFixturesToTempDir(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-cloudrun-test-'));
  const targetCloudRunDir = path.join(tmpDir, 'deploy', 'cloudrun');
  fs.mkdirSync(targetCloudRunDir, { recursive: true });

  for (const file of ['service.yaml', 'migrate-job.yaml', 'status-job.yaml', 'README.md']) {
    fs.copyFileSync(
      path.join(process.cwd(), 'deploy', 'cloudrun', file),
      path.join(targetCloudRunDir, file)
    );
  }
  return tmpDir;
}

function copyStagingCloudRunFixturesToTempDir(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-staging-cr-test-'));
  const targetCloudRunDir = path.join(tmpDir, 'deploy', 'cloudrun');
  fs.mkdirSync(targetCloudRunDir, { recursive: true });

  for (const file of ['staging-service.yaml', 'staging-migrate-job.yaml', 'staging-status-job.yaml']) {
    fs.copyFileSync(
      path.join(process.cwd(), 'deploy', 'cloudrun', file),
      path.join(targetCloudRunDir, file)
    );
  }
  return tmpDir;
}

describe('AIXSHOP Cloud Run Manifest YAML & Deployment Contract Guard', () => {
  test('validates real repository Cloud Run manifests and emits version-pinning warnings for key: latest', () => {
    const result = validateCloudRunManifests({ rootDir: process.cwd() });
    assert.equal(result.valid, true, `Expected valid manifests, errors: ${result.errors.join('; ')}`);
    assert.equal(result.errors.length, 0);
    assert.equal(result.files.length, 4);
    assert.ok(result.files.every((f) => f.valid));
    assert.equal(
      result.parsedSummary?.serviceImage,
      'REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop@sha256:IMAGE_DIGEST'
    );
    assert.equal(result.parsedSummary?.migrateJobImage, result.parsedSummary?.serviceImage);
    assert.equal(result.parsedSummary?.statusJobImage, result.parsedSummary?.serviceImage);
    assert.ok(
      result.warnings.some((w) => w.includes('key "latest"') && w.includes('numeric secret version')),
      'Expected warning reminding operators to pin numeric secret versions before production release'
    );
  });

  test('validates real repository Staging Cloud Run manifests including Cloud SQL annotations, strict SSL mode, and zero key: latest', () => {
    const result = validateStagingCloudRunManifests({ rootDir: process.cwd() });
    assert.equal(result.valid, true, `Expected valid staging manifests, errors: ${result.errors.join('; ')}`);
    assert.equal(result.errors.length, 0);
    assert.equal(result.files.length, 3);
    assert.ok(result.files.every((f) => f.valid));
    assert.equal(result.warnings.length, 0);
    assert.equal(
      result.parsedSummary?.serviceImage,
      'asia-southeast1-docker.pkg.dev/STAGING_PROJECT_ID/aixshop/aixshop@sha256:STAGING_IMAGE_DIGEST'
    );
    assert.equal(result.parsedSummary?.migrateJobImage, result.parsedSummary?.serviceImage);
    assert.equal(result.parsedSummary?.statusJobImage, result.parsedSummary?.serviceImage);
  });

  test('negative (staging): rejects missing Cloud SQL instance annotation, key: latest, or production secret leakage in staging manifests', () => {
    const tmpDir = copyStagingCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/staging-service.yaml');
      const svcUpdated = fs
        .readFileSync(svcPath, 'utf8')
        .replace('# run.googleapis.com/cloudsql-instances: STAGING_PROJECT_ID:asia-southeast1:STAGING_CLOUD_SQL_INSTANCE', '# removed-annotation')
        .replace('key: REPLACE_WITH_PINNED_SECRET_VERSION', 'key: latest');
      fs.writeFileSync(svcPath, svcUpdated, 'utf8');

      const migPath = path.join(tmpDir, 'deploy/cloudrun/staging-migrate-job.yaml');
      const migUpdated = fs
        .readFileSync(migPath, 'utf8')
        .replace('name: aixshop-staging-database-url', 'name: aixshop-database-url')
        .replace('# run.googleapis.com/cloudsql-instances: STAGING_PROJECT_ID:asia-southeast1:STAGING_CLOUD_SQL_INSTANCE', '# removed');
      fs.writeFileSync(migPath, migUpdated, 'utf8');

      const result = validateStagingCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('staging-service.yaml') && e.includes('cloudsql-instances')));
      assert.ok(result.errors.some((e) => e.includes('staging-migrate-job.yaml') && e.includes('cloudsql-instances')));
      assert.ok(result.errors.some((e) => e.includes('must never use key "latest"')));
      assert.ok(result.errors.some((e) => e.includes('aixshop-staging-database-url')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('parses .github/workflows/ci.yml safely as a valid YAML mapping', () => {
    const ciRaw = fs.readFileSync(path.join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const ciDoc = parseYamlMappingSafely(ciRaw, '.github/workflows/ci.yml');
    assert.equal(ciDoc.name, 'CI');
    assert.ok(ciDoc.jobs && typeof ciDoc.jobs === 'object');
  });

  test('negative: rejects malformed YAML syntax and indentation errors', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      fs.writeFileSync(
        svcPath,
        'apiVersion: serving.knative.dev/v1\nkind: Service\nmetadata:\n  name: aixshop-web\n   badIndent: [unclosed\n',
        'utf8'
      );
      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => /YAML|Unexpected|Parse/i.test(e)));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects tab indentation and unsafe YAML deserialization tags', () => {
    assert.throws(
      () => parseYamlMappingSafely('apiVersion: v1\n\tkind: Service\n', 'tab-test.yaml'),
      /Tab|YAML/i
    );
    assert.throws(
      () => parseYamlMappingSafely('payload: !!js/function "function(){}"\n', 'unsafe-tag.yaml'),
      /Unsafe YAML/i
    );
    assert.throws(
      () => parseYamlMappingSafely('kind: Service\n---\nkind: Job\n', 'multi-doc.yaml'),
      /single YAML mapping/i
    );
  });

  test('negative: rejects image digest mismatch between service.yaml and migrate-job.yaml', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const migratePath = path.join(tmpDir, 'deploy/cloudrun/migrate-job.yaml');
      const updated = fs
        .readFileSync(migratePath, 'utf8')
        .replace(
          '@sha256:IMAGE_DIGEST',
          '@sha256:0000000000000000000000000000000000000000000000000000000000000000'
        );
      fs.writeFileSync(migratePath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('Image parity mismatch')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects mutable :latest or :IMAGE_TAG references', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      const updated = fs
        .readFileSync(svcPath, 'utf8')
        .replace('@sha256:IMAGE_DIGEST', ':latest');
      fs.writeFileSync(svcPath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes(':latest')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects DATABASE_SSL="true" on Cloud SQL Unix Socket template', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const statusPath = path.join(tmpDir, 'deploy/cloudrun/status-job.yaml');
      const updated = fs
        .readFileSync(statusPath, 'utf8')
        .replace(
          '- name: DATABASE_SSL\n                  value: "false"',
          '- name: DATABASE_SSL\n                  value: "true"'
        );
      fs.writeFileSync(statusPath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('DATABASE_SSL must be "false"')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects wrong Job command/args in migrate-job.yaml and status-job.yaml', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const migratePath = path.join(tmpDir, 'deploy/cloudrun/migrate-job.yaml');
      const updatedMigrate = fs
        .readFileSync(migratePath, 'utf8')
        .replace('args: ["run", "db:migrate"]', 'args: ["run", "dev"]');
      fs.writeFileSync(migratePath, updatedMigrate, 'utf8');

      const statusPath = path.join(tmpDir, 'deploy/cloudrun/status-job.yaml');
      const updatedStatus = fs
        .readFileSync(statusPath, 'utf8')
        .replace('command: ["npm"]', 'command: ["node"]');
      fs.writeFileSync(statusPath, updatedStatus, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('migrate-job.yaml') && e.includes('db:migrate')));
      assert.ok(result.errors.some((e) => e.includes('status-job.yaml') && e.includes('db:status')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects wrong containerPort or health probe paths in service.yaml', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      const updated = fs
        .readFileSync(svcPath, 'utf8')
        .replace('containerPort: 8080', 'containerPort: 3000')
        .replace('path: /api/health/ready', 'path: /healthz');
      fs.writeFileSync(svcPath, updated, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('containerPort 8080')));
      assert.ok(result.errors.some((e) => e.includes('/api/health/ready')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('negative: rejects plaintext secrets in service.yaml and excess secrets in migrator job', () => {
    const tmpDir = copyCloudRunFixturesToTempDir();
    try {
      const svcPath = path.join(tmpDir, 'deploy/cloudrun/service.yaml');
      const updatedSvc = fs
        .readFileSync(svcPath, 'utf8')
        .replace(
          /- name: STRIPE_SECRET_KEY\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name: aixshop-stripe-secret-key\s*\n\s*key: latest/,
          `- name: STRIPE_SECRET_KEY\n              value: "${['sk', 'live', 'syntheticFixture01'].join('_')}"`
        );
      fs.writeFileSync(svcPath, updatedSvc, 'utf8');

      const migratePath = path.join(tmpDir, 'deploy/cloudrun/migrate-job.yaml');
      const updatedMigrate =
        fs.readFileSync(migratePath, 'utf8') +
        '                - name: STRIPE_SECRET_KEY\n' +
        '                  valueFrom:\n' +
        '                    secretKeyRef:\n' +
        '                      name: aixshop-stripe-secret-key\n' +
        '                      key: latest\n';
      fs.writeFileSync(migratePath, updatedMigrate, 'utf8');

      const result = validateCloudRunManifests({ rootDir: tmpDir });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('plaintext')));
      assert.ok(result.errors.some((e) => e.includes('least-privilege violation')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

