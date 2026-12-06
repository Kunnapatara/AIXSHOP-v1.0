import fs from 'node:fs';
import path from 'node:path';

export type StagingTemplateStatus = 'TEMPLATE VALID' | 'INVALID CONFIGURATION';
export type StagingDeploymentStatus =
  | 'DEPLOYMENT BLOCKED: PLACEHOLDER'
  | 'NO PLACEHOLDERS (VERIFY IN GCP)'
  | 'INVALID CONFIGURATION';

export interface CloudRunManifestFileResult {
  file: string;
  valid: boolean;
  errors: string[];
  warnings: string[];
  templateStatus?: StagingTemplateStatus;
  deploymentStatus?: StagingDeploymentStatus;
  deployable?: boolean;
  placeholders?: string[];
}

export interface CloudRunValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  files: CloudRunManifestFileResult[];
  templateStatus?: StagingTemplateStatus;
  deploymentStatus?: StagingDeploymentStatus;
  deployable?: boolean;
  placeholders?: string[];
  parsedSummary?: {
    serviceImage?: string;
    migrateJobImage?: string;
    statusJobImage?: string;
    retentionJobImage?: string;
    serviceName?: string;
    migrateJobName?: string;
    statusJobName?: string;
    retentionJobName?: string;
  };
}

export interface ValidateCloudRunOptions {
  rootDir?: string;
  servicePath?: string;
  migrateJobPath?: string;
  statusJobPath?: string;
  readmePath?: string;
}

const EXPECTED_IMAGE_PREFIX = 'REGION-docker.pkg.dev/PROJECT_ID/aixshop/aixshop';
const EXPECTED_IMAGE_PLACEHOLDER = `${EXPECTED_IMAGE_PREFIX}@sha256:IMAGE_DIGEST`;

const REQUIRED_SERVICE_SECRETS: ReadonlyArray<{ envName: string; secretName: string }> = [
  { envName: 'DATABASE_URL', secretName: 'aixshop-database-url' },
  { envName: 'SHOPIFY_TOKEN_ENCRYPTION_KEY', secretName: 'aixshop-shopify-token-encryption-key' },
  { envName: 'STRIPE_SECRET_KEY', secretName: 'aixshop-stripe-secret-key' },
  { envName: 'STRIPE_WEBHOOK_SECRET', secretName: 'aixshop-stripe-webhook-secret' },
  { envName: 'SMTP_USER', secretName: 'aixshop-smtp-user' },
  { envName: 'SMTP_PASS', secretName: 'aixshop-smtp-pass' },
];

const FORBIDDEN_MIGRATOR_SECRETS = new Set([
  'SHOPIFY_TOKEN_ENCRYPTION_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'SMTP_USER',
  'SMTP_PASS',
  'SHOPIFY_API_KEY',
  'SHOPIFY_API_SECRET',
  'AIXSHOP_OPS_DIAGNOSTICS_SECRET',
  'AIXSHOP_PLATFORM_REVIEWER_SECRET',
  'GEMINI_API_KEY',
]);

const SENSITIVE_ENV_NAME_RE = /(?:^|_)(?:DATABASE_URL|PASSWORD|PASS|SECRET|TOKEN|ENCRYPTION_KEY|API_KEY)$/i;
const PLAINTEXT_SECRET_VALUE_RE =
  /(?:postgresql?:\/\/[^:@\s]+:[^@\s]+@|sk_live_[A-Za-z0-9]{16,}|sk_test_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|shpat_[A-Za-z0-9]{16,}|re_[A-Za-z0-9]{16,})/;
const UNSAFE_YAML_TAG_RE = /(?:^|[\s:])(?:!!js\/|!!python\/|!ruby\/|!!javax\.|!!java\.)/m;

interface BunYamlRuntime {
  parse: (source: string) => unknown;
}

function getYamlParser(): BunYamlRuntime {
  const bunYaml = (globalThis as { Bun?: { YAML?: BunYamlRuntime } }).Bun?.YAML;
  if (!bunYaml || typeof bunYaml.parse !== 'function') {
    throw new Error(
      'Bun.YAML.parse is required to run Cloud Run manifest validation (execute with `bun`).'
    );
  }
  return bunYaml;
}

export function parseYamlMappingSafely(rawYaml: string, label: string): Record<string, any> {
  if (UNSAFE_YAML_TAG_RE.test(rawYaml)) {
    throw new Error(`${label}: Unsafe YAML deserialization tag is prohibited.`);
  }

  const parser = getYamlParser();
  const parsed = parser.parse(rawYaml);

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `${label}: Expected a single YAML mapping document, got ${Array.isArray(parsed) ? 'multi-document/array' : typeof parsed}.`
    );
  }

  return parsed as Record<string, any>;
}

interface EnvEntry {
  name?: string;
  value?: unknown;
  valueFrom?: {
    secretKeyRef?: {
      name?: string;
      key?: string;
    };
  };
}

function getEnvMap(
  envList: unknown,
  label: string,
  errors: string[],
  warnings: string[]
): Map<string, EnvEntry> {
  const map = new Map<string, EnvEntry>();
  if (!Array.isArray(envList)) {
    errors.push(`${label}: container.env must be a YAML sequence.`);
    return map;
  }

  for (const item of envList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${label}: container.env contains an invalid non-object entry.`);
      continue;
    }
    const entry = item as EnvEntry;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) {
      errors.push(`${label}: container.env entry is missing a valid string 'name'.`);
      continue;
    }
    if (map.has(name)) {
      errors.push(`${label}: duplicate env variable "${name}".`);
      continue;
    }
    map.set(name, entry);

    const hasPlainValue = entry.value !== undefined && entry.value !== null;
    const secretRef = entry.valueFrom?.secretKeyRef;

    if (hasPlainValue && typeof entry.value === 'string' && PLAINTEXT_SECRET_VALUE_RE.test(entry.value)) {
      errors.push(`${label}: env "${name}" appears to contain a plaintext credential.`);
    }

    if (SENSITIVE_ENV_NAME_RE.test(name)) {
      if (hasPlainValue) {
        errors.push(`${label}: sensitive env "${name}" must use valueFrom.secretKeyRef, not plaintext value.`);
      } else if (!secretRef?.name || !secretRef?.key) {
        errors.push(`${label}: sensitive env "${name}" must define valueFrom.secretKeyRef.name and key.`);
      }
    }

    if (secretRef?.name && String(secretRef.key) === 'latest') {
      warnings.push(
        `${label}: secret "${secretRef.name}" (env ${name}) uses key "latest" in template; pin an explicit numeric secret version before production release.`
      );
    }
  }

  return map;
}

function validateImageReference(image: unknown, label: string, errors: string[]): string | undefined {
  if (typeof image !== 'string' || !image.trim()) {
    errors.push(`${label}: container.image is missing or empty.`);
    return undefined;
  }
  const trimmed = image.trim();

  if (/:latest(?:$|@)/i.test(trimmed)) {
    errors.push(`${label}: container.image "${trimmed}" must not use mutable :latest tag.`);
  }
  if (/:IMAGE_TAG(?:$|@)/i.test(trimmed)) {
    errors.push(`${label}: container.image "${trimmed}" must not use mutable :IMAGE_TAG placeholder.`);
  }

  const atIndex = trimmed.indexOf('@sha256:');
  if (atIndex === -1) {
    errors.push(`${label}: container.image "${trimmed}" must pin an immutable @sha256: digest.`);
    return trimmed;
  }

  const repoPart = trimmed.slice(0, atIndex);
  const digestPart = trimmed.slice(atIndex + '@sha256:'.length);
  if (repoPart.includes(':')) {
    errors.push(`${label}: container.image "${trimmed}" should not rely on a mutable :tag alongside @sha256.`);
  }
  if (repoPart !== EXPECTED_IMAGE_PREFIX) {
    errors.push(
      `${label}: container.image repository "${repoPart}" does not match expected "${EXPECTED_IMAGE_PREFIX}".`
    );
  }
  if (digestPart !== 'IMAGE_DIGEST' && !/^[0-9a-f]{64}$/.test(digestPart)) {
    errors.push(
      `${label}: container.image digest "${digestPart}" must be placeholder "IMAGE_DIGEST" or a 64-character lowercase SHA-256 hex digest.`
    );
  }

  return trimmed;
}

function validateCloudSqlContract(
  rawYaml: string,
  annotations: Record<string, unknown> | undefined,
  envMap: Map<string, EnvEntry>,
  label: string,
  errors: string[]
): void {
  const sslEntry = envMap.get('DATABASE_SSL');
  if (!sslEntry || sslEntry.value !== 'false') {
    errors.push(
      `${label}: DATABASE_SSL must be "false" for the Cloud SQL Auth Proxy Unix Socket template (got ${JSON.stringify(sslEntry?.value)}).`
    );
  }

  const rejectEntry = envMap.get('DATABASE_SSL_REJECT_UNAUTHORIZED');
  if (!rejectEntry || rejectEntry.value !== 'true') {
    errors.push(
      `${label}: DATABASE_SSL_REJECT_UNAUTHORIZED must remain "true" (got ${JSON.stringify(rejectEntry?.value)}).`
    );
  }

  const pgSslMode = envMap.get('PGSSLMODE')?.value;
  if (
    typeof pgSslMode === 'string' &&
    ['require', 'verify-full', 'verify-ca'].includes(pgSslMode.trim().toLowerCase())
  ) {
    errors.push(
      `${label}: PGSSLMODE="${pgSslMode}" would implicitly enable PostgreSQL SSL over the Unix Socket.`
    );
  }

  const activeAnnotation = annotations?.['run.googleapis.com/cloudsql-instances'];
  const hasActiveAnnotation = typeof activeAnnotation === 'string' && activeAnnotation.trim().length > 0;
  const hasCommentedTemplateAnnotation = /^\s*#\s*run\.googleapis\.com\/cloudsql-instances:\s*\S+/m.test(
    rawYaml
  );

  if (!hasActiveAnnotation && !hasCommentedTemplateAnnotation) {
    errors.push(
      `${label}: missing run.googleapis.com/cloudsql-instances annotation (must be configured or present as documented template placeholder).`
    );
  }
}

export function validateCloudRunManifests(options: ValidateCloudRunOptions = {}): CloudRunValidationResult {
  const rootDir = options.rootDir || process.cwd();
  const serviceFile = options.servicePath || path.join(rootDir, 'deploy/cloudrun/service.yaml');
  const migrateFile = options.migrateJobPath || path.join(rootDir, 'deploy/cloudrun/migrate-job.yaml');
  const statusFile = options.statusJobPath || path.join(rootDir, 'deploy/cloudrun/status-job.yaml');
  const readmeFile = options.readmePath || path.join(rootDir, 'deploy/cloudrun/README.md');

  const files: CloudRunManifestFileResult[] = [];
  const allErrors: string[] = [];
  const allWarnings: string[] = [];

  const parsedDocs: {
    service?: Record<string, any>;
    migrate?: Record<string, any>;
    status?: Record<string, any>;
  } = {};

  const summary: NonNullable<CloudRunValidationResult['parsedSummary']> = {};

  // 1. Parse and validate service.yaml
  {
    const rel = path.relative(rootDir, serviceFile) || serviceFile;
    const errors: string[] = [];
    const warnings: string[] = [];
    try {
      const raw = fs.readFileSync(serviceFile, 'utf8');
      const doc = parseYamlMappingSafely(raw, rel);
      parsedDocs.service = doc;

      if (doc.apiVersion !== 'serving.knative.dev/v1') {
        errors.push(`${rel}: expected apiVersion "serving.knative.dev/v1", got ${JSON.stringify(doc.apiVersion)}.`);
      }
      if (doc.kind !== 'Service') {
        errors.push(`${rel}: expected kind "Service", got ${JSON.stringify(doc.kind)}.`);
      }
      if (doc.metadata?.name !== 'aixshop-web') {
        errors.push(`${rel}: expected metadata.name "aixshop-web", got ${JSON.stringify(doc.metadata?.name)}.`);
      }
      summary.serviceName = doc.metadata?.name;

      const templateAnnotations = doc.spec?.template?.metadata?.annotations as Record<string, unknown> | undefined;
      const podSpec = doc.spec?.template?.spec;
      if (!podSpec || typeof podSpec !== 'object') {
        errors.push(`${rel}: missing spec.template.spec.`);
      } else {
        const sa = podSpec.serviceAccountName;
        if (typeof sa !== 'string' || !sa.startsWith('aixshop-runtime@')) {
          errors.push(`${rel}: serviceAccountName must use aixshop-runtime@..., got ${JSON.stringify(sa)}.`);
        }

        const containers = Array.isArray(podSpec.containers) ? podSpec.containers : [];
        if (containers.length !== 1) {
          errors.push(`${rel}: expected exactly 1 container, found ${containers.length}.`);
        } else {
          const c = containers[0];
          summary.serviceImage = validateImageReference(c.image, rel, errors);

          if (c.command !== undefined || c.args !== undefined) {
            errors.push(`${rel}: service container must not override Dockerfile CMD with command/args.`);
          }

          const ports = Array.isArray(c.ports) ? c.ports : [];
          const hasPort8080 = ports.some((p: any) => p?.containerPort === 8080);
          if (!hasPort8080) {
            errors.push(`${rel}: container.ports must expose containerPort 8080.`);
          }

          if (c.startupProbe?.httpGet?.path !== '/api/health/ready' || c.startupProbe?.httpGet?.port !== 8080) {
            errors.push(`${rel}: startupProbe must target httpGet /api/health/ready on port 8080.`);
          }
          if (c.livenessProbe?.httpGet?.path !== '/api/health/live' || c.livenessProbe?.httpGet?.port !== 8080) {
            errors.push(`${rel}: livenessProbe must target httpGet /api/health/live on port 8080.`);
          }

          const envMap = getEnvMap(c.env, rel, errors, warnings);
          if (envMap.has('PORT')) {
            errors.push(`${rel}: PORT must not be declared in env (Cloud Run injects PORT dynamically).`);
          }
          if (envMap.get('NODE_ENV')?.value !== 'production') {
            errors.push(`${rel}: NODE_ENV must be "production".`);
          }
          if (envMap.get('TRUST_PROXY')?.value !== '1') {
            errors.push(`${rel}: TRUST_PROXY must be "1".`);
          }

          validateCloudSqlContract(raw, templateAnnotations, envMap, rel, errors);

          for (const reqSecret of REQUIRED_SERVICE_SECRETS) {
            const entry = envMap.get(reqSecret.envName);
            const ref = entry?.valueFrom?.secretKeyRef;
            if (!entry) {
              errors.push(`${rel}: missing required Secret env "${reqSecret.envName}".`);
            } else if (entry.value !== undefined) {
              errors.push(`${rel}: required Secret env "${reqSecret.envName}" must not use plaintext value.`);
            } else if (ref?.name !== reqSecret.secretName) {
              errors.push(
                `${rel}: env "${reqSecret.envName}" must reference secret "${reqSecret.secretName}", got ${JSON.stringify(ref?.name)}.`
              );
            }
          }
        }
      }
    } catch (err: any) {
      errors.push(err?.message || String(err));
    }

    files.push({ file: rel, valid: errors.length === 0, errors, warnings });
    allErrors.push(...errors);
    allWarnings.push(...warnings);
  }

  // 2 & 3. Parse and validate migrate-job.yaml & status-job.yaml
  const jobSpecs: Array<{
    kindKey: 'migrate' | 'status';
    filePath: string;
    expectedName: string;
    expectedArgs: [string, string];
  }> = [
    {
      kindKey: 'migrate',
      filePath: migrateFile,
      expectedName: 'aixshop-db-migrate',
      expectedArgs: ['run', 'db:migrate'],
    },
    {
      kindKey: 'status',
      filePath: statusFile,
      expectedName: 'aixshop-db-status',
      expectedArgs: ['run', 'db:status'],
    },
  ];

  for (const jobCfg of jobSpecs) {
    const rel = path.relative(rootDir, jobCfg.filePath) || jobCfg.filePath;
    const errors: string[] = [];
    const warnings: string[] = [];

    try {
      const raw = fs.readFileSync(jobCfg.filePath, 'utf8');
      const doc = parseYamlMappingSafely(raw, rel);
      parsedDocs[jobCfg.kindKey] = doc;

      if (doc.apiVersion !== 'run.googleapis.com/v1') {
        errors.push(`${rel}: expected apiVersion "run.googleapis.com/v1", got ${JSON.stringify(doc.apiVersion)}.`);
      }
      if (doc.kind !== 'Job') {
        errors.push(`${rel}: expected kind "Job", got ${JSON.stringify(doc.kind)}.`);
      }
      if (doc.metadata?.name !== jobCfg.expectedName) {
        errors.push(
          `${rel}: expected metadata.name "${jobCfg.expectedName}", got ${JSON.stringify(doc.metadata?.name)}.`
        );
      }

      if (jobCfg.kindKey === 'migrate') summary.migrateJobName = doc.metadata?.name;
      else summary.statusJobName = doc.metadata?.name;

      const execSpec = doc.spec?.template?.spec;
      if (!execSpec || typeof execSpec !== 'object') {
        errors.push(`${rel}: missing spec.template.spec.`);
      } else {
        if (execSpec.taskCount !== 1) {
          errors.push(`${rel}: spec.template.spec.taskCount must be 1, got ${JSON.stringify(execSpec.taskCount)}.`);
        }

        const taskMetaAnnotations = execSpec.template?.metadata?.annotations as Record<string, unknown> | undefined;
        const taskSpec = execSpec.template?.spec;
        if (!taskSpec || typeof taskSpec !== 'object') {
          errors.push(`${rel}: missing spec.template.spec.template.spec.`);
        } else {
          if (taskSpec.maxRetries !== 0) {
            errors.push(`${rel}: maxRetries must be 0, got ${JSON.stringify(taskSpec.maxRetries)}.`);
          }
          const sa = taskSpec.serviceAccountName;
          if (typeof sa !== 'string' || !sa.startsWith('aixshop-migrator@')) {
            errors.push(`${rel}: serviceAccountName must use aixshop-migrator@..., got ${JSON.stringify(sa)}.`);
          }

          const containers = Array.isArray(taskSpec.containers) ? taskSpec.containers : [];
          if (containers.length !== 1) {
            errors.push(`${rel}: expected exactly 1 container, found ${containers.length}.`);
          } else {
            const c = containers[0];
            const jobImage = validateImageReference(c.image, rel, errors);
            if (jobCfg.kindKey === 'migrate') summary.migrateJobImage = jobImage;
            else summary.statusJobImage = jobImage;

            const cmdOk = Array.isArray(c.command) && c.command.length === 1 && c.command[0] === 'npm';
            const argsOk =
              Array.isArray(c.args) &&
              c.args.length === 2 &&
              c.args[0] === jobCfg.expectedArgs[0] &&
              c.args[1] === jobCfg.expectedArgs[1];
            if (!cmdOk || !argsOk) {
              errors.push(
                `${rel}: expected command ["npm"] and args ${JSON.stringify(jobCfg.expectedArgs)}, got command=${JSON.stringify(c.command)} args=${JSON.stringify(c.args)}.`
              );
            }

            const envMap = getEnvMap(c.env, rel, errors, warnings);
            if (envMap.get('NODE_ENV')?.value !== 'production') {
              errors.push(`${rel}: NODE_ENV must be "production".`);
            }

            validateCloudSqlContract(raw, taskMetaAnnotations, envMap, rel, errors);

            const dbUrlEntry = envMap.get('DATABASE_URL');
            if (!dbUrlEntry) {
              errors.push(`${rel}: missing required DATABASE_URL Secret reference.`);
            } else if (dbUrlEntry.value !== undefined) {
              errors.push(`${rel}: DATABASE_URL must not use plaintext value.`);
            } else if (dbUrlEntry.valueFrom?.secretKeyRef?.name !== 'aixshop-database-url') {
              errors.push(
                `${rel}: DATABASE_URL must reference secret "aixshop-database-url", got ${JSON.stringify(dbUrlEntry.valueFrom?.secretKeyRef?.name)}.`
              );
            }

            for (const envName of envMap.keys()) {
              if (FORBIDDEN_MIGRATOR_SECRETS.has(envName)) {
                errors.push(
                  `${rel}: migrator job must not receive non-database secret "${envName}" (least-privilege violation).`
                );
              }
            }
          }
        }
      }
    } catch (err: any) {
      errors.push(err?.message || String(err));
    }

    files.push({ file: rel, valid: errors.length === 0, errors, warnings });
    allErrors.push(...errors);
    allWarnings.push(...warnings);
  }

  // 4. Cross-manifest Immutable Image Digest Parity
  if (summary.serviceImage && summary.migrateJobImage && summary.serviceImage !== summary.migrateJobImage) {
    const msg = `Image parity mismatch: service.yaml (${summary.serviceImage}) !== migrate-job.yaml (${summary.migrateJobImage}).`;
    allErrors.push(msg);
    files[1]?.errors.push(msg);
    if (files[1]) files[1].valid = false;
  }
  if (summary.serviceImage && summary.statusJobImage && summary.serviceImage !== summary.statusJobImage) {
    const msg = `Image parity mismatch: service.yaml (${summary.serviceImage}) !== status-job.yaml (${summary.statusJobImage}).`;
    allErrors.push(msg);
    files[2]?.errors.push(msg);
    if (files[2]) files[2].valid = false;
  }

  // 5. README Consistency Check (when present)
  if (fs.existsSync(readmeFile)) {
    const rel = path.relative(rootDir, readmeFile) || readmeFile;
    const errors: string[] = [];
    const warnings: string[] = [];
    const readmeText = fs.readFileSync(readmeFile, 'utf8');
    if (!readmeText.includes(EXPECTED_IMAGE_PLACEHOLDER)) {
      errors.push(`${rel}: expected documentation of immutable image digest "${EXPECTED_IMAGE_PLACEHOLDER}".`);
    }
    if (!readmeText.includes('DATABASE_SSL: "false"') && !readmeText.includes('`DATABASE_SSL: "false"`')) {
      errors.push(`${rel}: expected documentation of DATABASE_SSL: "false" for Cloud SQL Unix Socket mode.`);
    }
    if (!readmeText.includes('aixshop-db-migrate') || !readmeText.includes('aixshop-db-status') || !readmeText.includes('aixshop-web')) {
      errors.push(`${rel}: missing documented references to aixshop-web, aixshop-db-migrate, or aixshop-db-status.`);
    }
    files.push({ file: rel, valid: errors.length === 0, errors, warnings });
    allErrors.push(...errors);
    allWarnings.push(...warnings);
  }

  return {
    valid: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    files,
    parsedSummary: summary,
  };
}

export interface ValidateStagingCloudRunOptions {
  rootDir?: string;
  stagingServicePath?: string;
  stagingMigrateJobPath?: string;
  stagingStatusJobPath?: string;
  stagingRetentionJobPath?: string;
}

const STAGING_REGION = 'asia-southeast1';
const POSITIVE_NUMERIC_VERSION_RE = /^[1-9]\d*$/;
const PRODUCTION_RESOURCE_NAME_RE =
  /^(?:aixshop-database-url|aixshop-shopify-token-encryption-key|aixshop-stripe-secret-key|aixshop-stripe-webhook-secret|aixshop-smtp-user|aixshop-smtp-pass|aixshop-shopify-api-key|aixshop-shopify-api-secret|aixshop-ops-diagnostics-secret|aixshop-platform-reviewer-secret|aixshop-gemini-api-key)$/;

const REQUIRED_STAGING_SERVICE_SECRETS: ReadonlyArray<{ envName: string; secretName: string }> = [
  { envName: 'DATABASE_URL', secretName: 'aixshop-staging-database-url' },
  { envName: 'SHOPIFY_TOKEN_ENCRYPTION_KEY', secretName: 'aixshop-staging-shopify-token-encryption-key' },
  { envName: 'STRIPE_SECRET_KEY', secretName: 'aixshop-staging-stripe-secret-key' },
  { envName: 'STRIPE_WEBHOOK_SECRET', secretName: 'aixshop-staging-stripe-webhook-secret' },
  { envName: 'SMTP_USER', secretName: 'aixshop-staging-smtp-user' },
  { envName: 'SMTP_PASS', secretName: 'aixshop-staging-smtp-pass' },
];

function validateStagingImageReference(
  image: unknown,
  label: string,
  errors: string[],
  placeholders: string[]
): string | undefined {
  if (typeof image !== 'string' || !image.trim()) {
    errors.push(`${label}: container.image is missing or empty.`);
    return undefined;
  }
  const trimmed = image.trim();

  if (/:latest(?:$|@)/i.test(trimmed)) {
    errors.push(`${label}: container.image "${trimmed}" must not use mutable :latest tag.`);
  }
  if (/:IMAGE_TAG(?:$|@)/i.test(trimmed)) {
    errors.push(`${label}: container.image "${trimmed}" must not use mutable :IMAGE_TAG placeholder.`);
  }
  if (trimmed.includes('REGION-docker.pkg.dev/PROJECT_ID/') || trimmed.includes('/PROJECT_ID/')) {
    errors.push(`${label}: container.image "${trimmed}" must not reference Production placeholder PROJECT_ID.`);
  }

  const atIndex = trimmed.indexOf('@sha256:');
  if (atIndex === -1) {
    errors.push(`${label}: container.image "${trimmed}" must pin an immutable @sha256: digest.`);
    return trimmed;
  }

  const repoPart = trimmed.slice(0, atIndex);
  const digestPart = trimmed.slice(atIndex + '@sha256:'.length);
  if (repoPart.includes(':')) {
    errors.push(`${label}: container.image "${trimmed}" should not rely on a mutable :tag alongside @sha256.`);
  }

  const repoMatch = /^([a-z0-9-]+)-docker\.pkg\.dev\/([^/]+)\/aixshop\/aixshop$/.exec(repoPart);
  if (!repoMatch) {
    errors.push(
      `${label}: container.image repository "${repoPart}" must target ${STAGING_REGION}-docker.pkg.dev/<PROJECT>/aixshop/aixshop.`
    );
  } else {
    const [, repoRegion, repoProject] = repoMatch;
    if (repoRegion !== STAGING_REGION) {
      errors.push(
        `${label}: container.image region "${repoRegion}" must match Staging region "${STAGING_REGION}".`
      );
    }
    if (repoProject === 'STAGING_PROJECT_ID') {
      placeholders.push('image:STAGING_PROJECT_ID');
    } else if (/(?:^|[-_])prod(?:$|[-_])|production/i.test(repoProject)) {
      errors.push(`${label}: container.image repository project "${repoProject}" appears to reference Production.`);
    }
  }

  if (digestPart === 'STAGING_IMAGE_DIGEST') {
    placeholders.push('image:STAGING_IMAGE_DIGEST');
  } else if (!/^[0-9a-f]{64}$/.test(digestPart)) {
    errors.push(
      `${label}: container.image digest "${digestPart}" must be placeholder "STAGING_IMAGE_DIGEST" or a 64-character lowercase SHA-256 hex digest.`
    );
  }

  return trimmed;
}

function validateStagingSecretKeyVersion(
  secretName: string | undefined,
  secretKey: unknown,
  envName: string,
  label: string,
  errors: string[],
  placeholders: string[]
): void {
  if (secretName && PRODUCTION_RESOURCE_NAME_RE.test(secretName)) {
    errors.push(
      `${label}: env "${envName}" references Production secret "${secretName}" instead of a Staging-scoped "aixshop-staging-*" secret.`
    );
  }

  const keyStr = secretKey === undefined || secretKey === null ? '' : String(secretKey).trim();
  if (!keyStr) {
    errors.push(`${label}: staging secret "${secretName}" (env ${envName}) is missing a secretKeyRef.key.`);
    return;
  }
  if (keyStr === 'latest') {
    errors.push(`${label}: staging secret "${secretName}" (env ${envName}) must never use key "latest".`);
    return;
  }
  if (keyStr === 'REPLACE_WITH_PINNED_SECRET_VERSION') {
    placeholders.push(`${envName}:secretKeyRef.key=REPLACE_WITH_PINNED_SECRET_VERSION`);
    return;
  }
  if (!POSITIVE_NUMERIC_VERSION_RE.test(keyStr)) {
    errors.push(
      `${label}: staging secret "${secretName}" (env ${envName}) must use a positive numeric version (or template placeholder "REPLACE_WITH_PINNED_SECRET_VERSION"), got ${JSON.stringify(secretKey)}.`
    );
  }
}

function validateStagingEnvironmentAndRegion(
  doc: Record<string, any>,
  raw: string,
  annotations: Record<string, unknown> | undefined,
  label: string,
  errors: string[],
  placeholders: string[]
): void {
  const regionLabel = doc.metadata?.labels?.['cloud.googleapis.com/location'];
  if (regionLabel !== STAGING_REGION) {
    errors.push(
      `${label}: metadata.labels["cloud.googleapis.com/location"] must be "${STAGING_REGION}", got ${JSON.stringify(regionLabel)}.`
    );
  }

  // Scan non-comment YAML lines for accidental plaintext credentials or Production placeholder leakage
  const nonCommentLines = raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  if (PLAINTEXT_SECRET_VALUE_RE.test(nonCommentLines)) {
    errors.push(`${label}: manifest contains an embedded plaintext credential or API token.`);
  }
  if (nonCommentLines.includes('PROJECT_ID:REGION:CLOUD_SQL_INSTANCE')) {
    errors.push(`${label}: manifest contains Production placeholder "PROJECT_ID:REGION:CLOUD_SQL_INSTANCE".`);
  }

  const activeCloudSql = annotations?.['run.googleapis.com/cloudsql-instances'];
  if (typeof activeCloudSql === 'string' && activeCloudSql.trim().length > 0) {
    const conn = activeCloudSql.trim();
    const parts = conn.split(':');
    if (parts.length !== 3 || parts.some((p) => !p.trim())) {
      errors.push(`${label}: active run.googleapis.com/cloudsql-instances "${conn}" must be PROJECT:REGION:INSTANCE.`);
    } else {
      const [proj, region, inst] = parts;
      if (region !== STAGING_REGION) {
        errors.push(`${label}: Cloud SQL region "${region}" must match "${STAGING_REGION}".`);
      }
      if (proj === 'STAGING_PROJECT_ID' || inst === 'STAGING_CLOUD_SQL_INSTANCE') {
        placeholders.push('annotation:cloudsql-instances');
      }
      if (/(?:^|[-_])prod(?:$|[-_])|production/i.test(`${proj}:${inst}`)) {
        errors.push(`${label}: Cloud SQL connection "${conn}" appears to reference a Production instance.`);
      }
    }
  } else if (/^\s*#\s*run\.googleapis\.com\/cloudsql-instances:\s*\S+/m.test(raw)) {
    placeholders.push('annotation:cloudsql-instances');
  }
}

function finalizeStagingFileResult(
  file: string,
  errors: string[],
  warnings: string[],
  placeholders: string[]
): CloudRunManifestFileResult {
  const uniquePlaceholders = Array.from(new Set(placeholders));
  const valid = errors.length === 0;
  const templateStatus: StagingTemplateStatus = valid ? 'TEMPLATE VALID' : 'INVALID CONFIGURATION';
  const deploymentStatus: StagingDeploymentStatus = !valid
    ? 'INVALID CONFIGURATION'
    : uniquePlaceholders.length > 0
    ? 'DEPLOYMENT BLOCKED: PLACEHOLDER'
    : 'NO PLACEHOLDERS (VERIFY IN GCP)';

  return {
    file,
    valid,
    errors,
    warnings,
    templateStatus,
    deploymentStatus,
    deployable: valid && uniquePlaceholders.length === 0,
    placeholders: uniquePlaceholders,
  };
}

export function validateStagingCloudRunManifests(
  options: ValidateStagingCloudRunOptions = {}
): CloudRunValidationResult {
  const rootDir = options.rootDir || process.cwd();
  const serviceFile = options.stagingServicePath || path.join(rootDir, 'deploy/cloudrun/staging-service.yaml');
  const migrateFile =
    options.stagingMigrateJobPath || path.join(rootDir, 'deploy/cloudrun/staging-migrate-job.yaml');
  const statusFile =
    options.stagingStatusJobPath || path.join(rootDir, 'deploy/cloudrun/staging-status-job.yaml');
  const retentionFile =
    options.stagingRetentionJobPath || path.join(rootDir, 'deploy/cloudrun/staging-retention-job.yaml');

  const files: CloudRunManifestFileResult[] = [];
  const allErrors: string[] = [];
  const allWarnings: string[] = [];
  const allPlaceholders: string[] = [];
  const summary: NonNullable<CloudRunValidationResult['parsedSummary']> = {};

  // 1. Validate staging-service.yaml
  {
    const rel = path.relative(rootDir, serviceFile) || serviceFile;
    const errors: string[] = [];
    const warnings: string[] = [];
    const placeholders: string[] = [];
    try {
      const raw = fs.readFileSync(serviceFile, 'utf8');
      const doc = parseYamlMappingSafely(raw, rel);

      if (doc.apiVersion !== 'serving.knative.dev/v1') {
        errors.push(`${rel}: expected apiVersion "serving.knative.dev/v1", got ${JSON.stringify(doc.apiVersion)}.`);
      }
      if (doc.kind !== 'Service') {
        errors.push(`${rel}: expected kind "Service", got ${JSON.stringify(doc.kind)}.`);
      }
      if (doc.metadata?.name !== 'aixshop-staging-web') {
        errors.push(
          `${rel}: expected metadata.name "aixshop-staging-web" (isolated from Production), got ${JSON.stringify(doc.metadata?.name)}.`
        );
      }
      summary.serviceName = doc.metadata?.name;

      const templateAnnotations = doc.spec?.template?.metadata?.annotations as Record<string, unknown> | undefined;
      validateStagingEnvironmentAndRegion(doc, raw, templateAnnotations, rel, errors, placeholders);

      const maxScaleRaw = templateAnnotations?.['autoscaling.knative.dev/maxScale'];
      const maxScaleNum = Number(maxScaleRaw);
      if (!Number.isFinite(maxScaleNum) || maxScaleNum > 1 || maxScaleNum < 1) {
        errors.push(`${rel}: staging autoscaling maxScale must be capped at "1", got ${JSON.stringify(maxScaleRaw)}.`);
      }

      const podSpec = doc.spec?.template?.spec;
      if (!podSpec || typeof podSpec !== 'object') {
        errors.push(`${rel}: missing spec.template.spec.`);
      } else {
        const sa = podSpec.serviceAccountName;
        if (typeof sa !== 'string' || !/^aixshop-staging-runtime@[^@\s]+\.iam\.gserviceaccount\.com$/.test(sa)) {
          errors.push(
            `${rel}: serviceAccountName must use aixshop-staging-runtime@<PROJECT>.iam.gserviceaccount.com (isolated from Production), got ${JSON.stringify(sa)}.`
          );
        } else if (sa.includes('@STAGING_PROJECT_ID.iam.gserviceaccount.com')) {
          placeholders.push('serviceAccountName:STAGING_PROJECT_ID');
        } else if (/(?:^|[@._-])(prod|production)(?:[.@_-]|$)/i.test(sa)) {
          errors.push(`${rel}: serviceAccountName "${sa}" appears to reference Production.`);
        }

        const containers = Array.isArray(podSpec.containers) ? podSpec.containers : [];
        if (containers.length !== 1) {
          errors.push(`${rel}: expected exactly 1 container, found ${containers.length}.`);
        } else {
          const c = containers[0];
          summary.serviceImage = validateStagingImageReference(c.image, rel, errors, placeholders);

          if (c.command !== undefined || c.args !== undefined) {
            errors.push(`${rel}: staging service container must not override Dockerfile CMD with command/args.`);
          }

          const ports = Array.isArray(c.ports) ? c.ports : [];
          if (!ports.some((p: any) => p?.containerPort === 8080)) {
            errors.push(`${rel}: container.ports must expose containerPort 8080.`);
          }

          if (c.startupProbe?.httpGet?.path !== '/api/health/ready' || c.startupProbe?.httpGet?.port !== 8080) {
            errors.push(`${rel}: startupProbe must target httpGet /api/health/ready on port 8080.`);
          }
          if (c.livenessProbe?.httpGet?.path !== '/api/health/live' || c.livenessProbe?.httpGet?.port !== 8080) {
            errors.push(`${rel}: livenessProbe must target httpGet /api/health/live on port 8080.`);
          }

          const envMap = getEnvMap(c.env, rel, errors, warnings);
          if (envMap.has('PORT')) {
            errors.push(`${rel}: PORT must not be declared in env.`);
          }
          if (envMap.get('NODE_ENV')?.value !== 'production') {
            errors.push(`${rel}: NODE_ENV must be "production".`);
          }
          if (envMap.get('TRUST_PROXY')?.value !== '1') {
            errors.push(`${rel}: TRUST_PROXY must be "1".`);
          }
          if (envMap.get('REQUIRE_EMAIL_VERIFICATION_FOR_BILLING')?.value !== 'true') {
            errors.push(`${rel}: REQUIRE_EMAIL_VERIFICATION_FOR_BILLING must be "true" in staging.`);
          }
          if (envMap.get('BILLING_RECOVERY_ENABLED')?.value !== 'false') {
            errors.push(`${rel}: BILLING_RECOVERY_ENABLED must be "false" in Cloud Run web service.`);
          }
          if (envMap.get('BILLING_EMAIL_RETRY_ENABLED')?.value !== 'false') {
            errors.push(`${rel}: BILLING_EMAIL_RETRY_ENABLED must be "false" in Cloud Run web service.`);
          }

          validateCloudSqlContract(raw, templateAnnotations, envMap, rel, errors);

          for (const [envName, entry] of envMap.entries()) {
            if (typeof entry.value === 'string' && entry.value.includes('REPLACE_WITH_')) {
              placeholders.push(`env:${envName}`);
            }
            if (entry.valueFrom?.secretKeyRef) {
              validateStagingSecretKeyVersion(
                entry.valueFrom.secretKeyRef.name,
                entry.valueFrom.secretKeyRef.key,
                envName,
                rel,
                errors,
                placeholders
              );
            }
          }

          for (const reqSecret of REQUIRED_STAGING_SERVICE_SECRETS) {
            const entry = envMap.get(reqSecret.envName);
            const ref = entry?.valueFrom?.secretKeyRef;
            if (!entry) {
              errors.push(`${rel}: missing required Staging Secret env "${reqSecret.envName}".`);
            } else if (entry.value !== undefined) {
              errors.push(`${rel}: required Secret env "${reqSecret.envName}" must not use plaintext value.`);
            } else if (ref?.name !== reqSecret.secretName) {
              errors.push(
                `${rel}: env "${reqSecret.envName}" must reference staging secret "${reqSecret.secretName}", got ${JSON.stringify(ref?.name)}.`
              );
            }
          }
        }
      }
    } catch (err: any) {
      errors.push(err?.message || String(err));
    }

    const res = finalizeStagingFileResult(rel, errors, warnings, placeholders);
    files.push(res);
    allErrors.push(...errors);
    allWarnings.push(...warnings);
    allPlaceholders.push(...(res.placeholders || []));
  }

  // 2, 3, 4. Validate staging-migrate-job.yaml, staging-status-job.yaml, staging-retention-job.yaml
  const stagingJobSpecs: Array<{
    kindKey: 'migrate' | 'status' | 'retention';
    filePath: string;
    expectedName: string;
    expectedServiceAccountPrefix: string;
    expectedArgs: [string, string];
    requireParallelismOne?: boolean;
    maxTimeoutSeconds?: number;
    expectedCpu?: string;
    expectedMemory?: string;
    strictDatabaseSecretOnly?: boolean;
  }> = [
    {
      kindKey: 'migrate',
      filePath: migrateFile,
      expectedName: 'aixshop-staging-db-migrate',
      expectedServiceAccountPrefix: 'aixshop-staging-migrator@',
      expectedArgs: ['run', 'db:migrate'],
    },
    {
      kindKey: 'status',
      filePath: statusFile,
      expectedName: 'aixshop-staging-db-status',
      expectedServiceAccountPrefix: 'aixshop-staging-migrator@',
      expectedArgs: ['run', 'db:status'],
    },
    {
      kindKey: 'retention',
      filePath: retentionFile,
      expectedName: 'aixshop-staging-retention-cleanup',
      expectedServiceAccountPrefix: 'aixshop-staging-retention@',
      expectedArgs: ['run', 'retention:cleanup'],
      requireParallelismOne: true,
      maxTimeoutSeconds: 300,
      expectedCpu: '500m',
      expectedMemory: '256Mi',
      strictDatabaseSecretOnly: true,
    },
  ];

  for (const jobCfg of stagingJobSpecs) {
    const rel = path.relative(rootDir, jobCfg.filePath) || jobCfg.filePath;
    const errors: string[] = [];
    const warnings: string[] = [];
    const placeholders: string[] = [];

    try {
      const raw = fs.readFileSync(jobCfg.filePath, 'utf8');
      const doc = parseYamlMappingSafely(raw, rel);

      if (doc.apiVersion !== 'run.googleapis.com/v1') {
        errors.push(`${rel}: expected apiVersion "run.googleapis.com/v1", got ${JSON.stringify(doc.apiVersion)}.`);
      }
      if (doc.kind !== 'Job') {
        errors.push(`${rel}: expected kind "Job", got ${JSON.stringify(doc.kind)}.`);
      }
      if (doc.metadata?.name !== jobCfg.expectedName) {
        errors.push(
          `${rel}: expected metadata.name "${jobCfg.expectedName}", got ${JSON.stringify(doc.metadata?.name)}.`
        );
      }

      if (jobCfg.kindKey === 'migrate') summary.migrateJobName = doc.metadata?.name;
      else if (jobCfg.kindKey === 'status') summary.statusJobName = doc.metadata?.name;
      else summary.retentionJobName = doc.metadata?.name;

      const execSpec = doc.spec?.template?.spec;
      const taskMetaAnnotations = execSpec?.template?.metadata?.annotations as Record<string, unknown> | undefined;
      validateStagingEnvironmentAndRegion(doc, raw, taskMetaAnnotations, rel, errors, placeholders);

      if (!execSpec || typeof execSpec !== 'object') {
        errors.push(`${rel}: missing spec.template.spec.`);
      } else {
        if (execSpec.taskCount !== 1) {
          errors.push(`${rel}: spec.template.spec.taskCount must be 1, got ${JSON.stringify(execSpec.taskCount)}.`);
        }
        if (jobCfg.requireParallelismOne && execSpec.parallelism !== 1) {
          errors.push(
            `${rel}: spec.template.spec.parallelism must be 1, got ${JSON.stringify(execSpec.parallelism)}.`
          );
        }

        const taskSpec = execSpec.template?.spec;
        if (!taskSpec || typeof taskSpec !== 'object') {
          errors.push(`${rel}: missing spec.template.spec.template.spec.`);
        } else {
          if (taskSpec.maxRetries !== 0) {
            errors.push(`${rel}: maxRetries must be 0, got ${JSON.stringify(taskSpec.maxRetries)}.`);
          }
          if (jobCfg.maxTimeoutSeconds !== undefined) {
            const timeout = taskSpec.timeoutSeconds;
            if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout > jobCfg.maxTimeoutSeconds) {
              errors.push(
                `${rel}: timeoutSeconds must be > 0 and <= ${jobCfg.maxTimeoutSeconds}, got ${JSON.stringify(timeout)}.`
              );
            }
          }

          const sa = taskSpec.serviceAccountName;
          const saPrefixEscaped = jobCfg.expectedServiceAccountPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const saRegex = new RegExp(`^${saPrefixEscaped}[^@\\s]+\\.iam\\.gserviceaccount\\.com$`);
          if (typeof sa !== 'string' || !saRegex.test(sa)) {
            errors.push(
              `${rel}: serviceAccountName must use ${jobCfg.expectedServiceAccountPrefix}<PROJECT>.iam.gserviceaccount.com (isolated from Production), got ${JSON.stringify(sa)}.`
            );
          } else if (sa.includes('@STAGING_PROJECT_ID.iam.gserviceaccount.com')) {
            placeholders.push('serviceAccountName:STAGING_PROJECT_ID');
          } else if (/(?:^|[@._-])(prod|production)(?:[.@_-]|$)/i.test(sa)) {
            errors.push(`${rel}: serviceAccountName "${sa}" appears to reference Production.`);
          }

          const containers = Array.isArray(taskSpec.containers) ? taskSpec.containers : [];
          if (containers.length !== 1) {
            errors.push(`${rel}: expected exactly 1 container, found ${containers.length}.`);
          } else {
            const c = containers[0];
            const jobImage = validateStagingImageReference(c.image, rel, errors, placeholders);
            if (jobCfg.kindKey === 'migrate') summary.migrateJobImage = jobImage;
            else if (jobCfg.kindKey === 'status') summary.statusJobImage = jobImage;
            else summary.retentionJobImage = jobImage;

            const cmdOk = Array.isArray(c.command) && c.command.length === 1 && c.command[0] === 'npm';
            const argsOk =
              Array.isArray(c.args) &&
              c.args.length === 2 &&
              c.args[0] === jobCfg.expectedArgs[0] &&
              c.args[1] === jobCfg.expectedArgs[1];
            if (!cmdOk || !argsOk) {
              errors.push(
                `${rel}: expected command ["npm"] and args ${JSON.stringify(jobCfg.expectedArgs)}, got command=${JSON.stringify(c.command)} args=${JSON.stringify(c.args)}.`
              );
            }

            if (jobCfg.expectedCpu && c.resources?.limits?.cpu !== jobCfg.expectedCpu) {
              errors.push(
                `${rel}: resources.limits.cpu must be ${JSON.stringify(jobCfg.expectedCpu)}, got ${JSON.stringify(c.resources?.limits?.cpu)}.`
              );
            }
            if (jobCfg.expectedMemory && c.resources?.limits?.memory !== jobCfg.expectedMemory) {
              errors.push(
                `${rel}: resources.limits.memory must be ${JSON.stringify(jobCfg.expectedMemory)}, got ${JSON.stringify(c.resources?.limits?.memory)}.`
              );
            }

            const envMap = getEnvMap(c.env, rel, errors, warnings);
            if (envMap.get('NODE_ENV')?.value !== 'production') {
              errors.push(`${rel}: NODE_ENV must be "production".`);
            }

            validateCloudSqlContract(raw, taskMetaAnnotations, envMap, rel, errors);

            const dbUrlEntry = envMap.get('DATABASE_URL');
            if (!dbUrlEntry) {
              errors.push(`${rel}: missing required DATABASE_URL Secret reference.`);
            } else if (dbUrlEntry.value !== undefined) {
              errors.push(`${rel}: DATABASE_URL must not use plaintext value.`);
            } else {
              if (dbUrlEntry.valueFrom?.secretKeyRef?.name !== 'aixshop-staging-database-url') {
                errors.push(
                  `${rel}: DATABASE_URL must reference staging secret "aixshop-staging-database-url", got ${JSON.stringify(dbUrlEntry.valueFrom?.secretKeyRef?.name)}.`
                );
              }
              validateStagingSecretKeyVersion(
                dbUrlEntry.valueFrom?.secretKeyRef?.name,
                dbUrlEntry.valueFrom?.secretKeyRef?.key,
                'DATABASE_URL',
                rel,
                errors,
                placeholders
              );
            }

            for (const [envName, entry] of envMap.entries()) {
              if (FORBIDDEN_MIGRATOR_SECRETS.has(envName)) {
                errors.push(
                  `${rel}: staging job must not receive non-database secret "${envName}" (least-privilege violation).`
                );
              }
              if (jobCfg.strictDatabaseSecretOnly && entry.valueFrom?.secretKeyRef && envName !== 'DATABASE_URL') {
                errors.push(
                  `${rel}: retention cleanup job must only access DATABASE_URL secret, found extra secretKeyRef for "${envName}".`
                );
              }
            }
          }
        }
      }
    } catch (err: any) {
      errors.push(err?.message || String(err));
    }

    const res = finalizeStagingFileResult(rel, errors, warnings, placeholders);
    files.push(res);
    allErrors.push(...errors);
    allWarnings.push(...warnings);
    allPlaceholders.push(...(res.placeholders || []));
  }

  // 5. Cross-manifest Staging Immutable Image Digest Parity
  const parityTargets: Array<{ idx: number; label: string; image?: string }> = [
    { idx: 1, label: 'staging-migrate-job.yaml', image: summary.migrateJobImage },
    { idx: 2, label: 'staging-status-job.yaml', image: summary.statusJobImage },
    { idx: 3, label: 'staging-retention-job.yaml', image: summary.retentionJobImage },
  ];
  for (const target of parityTargets) {
    if (summary.serviceImage && target.image && summary.serviceImage !== target.image) {
      const msg = `Staging image parity mismatch: staging-service.yaml (${summary.serviceImage}) !== ${target.label} (${target.image}).`;
      allErrors.push(msg);
      const fileEntry = files[target.idx];
      if (fileEntry) {
        fileEntry.errors.push(msg);
        fileEntry.valid = false;
        fileEntry.templateStatus = 'INVALID CONFIGURATION';
        fileEntry.deploymentStatus = 'INVALID CONFIGURATION';
        fileEntry.deployable = false;
      }
    }
  }

  const valid = allErrors.length === 0;
  const uniquePlaceholders = Array.from(new Set(allPlaceholders));
  const templateStatus: StagingTemplateStatus = valid ? 'TEMPLATE VALID' : 'INVALID CONFIGURATION';
  const deploymentStatus: StagingDeploymentStatus = !valid
    ? 'INVALID CONFIGURATION'
    : uniquePlaceholders.length > 0
    ? 'DEPLOYMENT BLOCKED: PLACEHOLDER'
    : 'NO PLACEHOLDERS (VERIFY IN GCP)';

  return {
    valid,
    errors: allErrors,
    warnings: allWarnings,
    files,
    templateStatus,
    deploymentStatus,
    deployable: valid && uniquePlaceholders.length === 0,
    placeholders: uniquePlaceholders,
    parsedSummary: summary,
  };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('validate-cloudrun-manifests') &&
  !process.argv[1]?.includes('.test.');

if (isDirectExecution) {
  const prodResult = validateCloudRunManifests();
  const hasStagingManifests = fs.existsSync(
    path.join(process.cwd(), 'deploy/cloudrun/staging-service.yaml')
  );
  const stagingResult = hasStagingManifests ? validateStagingCloudRunManifests() : null;

  const combinedFiles = [...prodResult.files, ...(stagingResult ? stagingResult.files : [])];
  const combinedErrors = [...prodResult.errors, ...(stagingResult ? stagingResult.errors : [])];
  const combinedWarnings = [...prodResult.warnings, ...(stagingResult ? stagingResult.warnings : [])];

  for (const fileResult of combinedFiles) {
    if (fileResult.valid) {
      const statusSuffix = fileResult.deploymentStatus
        ? ` [${fileResult.templateStatus} | ${fileResult.deploymentStatus}]`
        : '';
      console.log(`[PASS] ${fileResult.file}${statusSuffix}`);
    } else {
      const statusSuffix = fileResult.templateStatus ? ` [${fileResult.templateStatus}]` : '';
      console.error(`[FAIL] ${fileResult.file}${statusSuffix}`);
      for (const err of fileResult.errors) {
        console.error(`  ERROR: ${err}`);
      }
    }
  }

  if (stagingResult) {
    console.log(
      `\n[AIXSHOP Staging Status] Template: ${stagingResult.templateStatus} | Deployment: ${stagingResult.deploymentStatus} (${stagingResult.placeholders?.length || 0} placeholder(s))`
    );
  }

  if (combinedWarnings.length > 0) {
    console.warn('\n[WARNINGS — Release Readiness Notes]');
    for (const warn of combinedWarnings) {
      console.warn(`  WARN: ${warn}`);
    }
  }

  if (combinedErrors.length > 0) {
    console.error(`\n[AIXSHOP Cloud Run Guard] Validation FAILED (${combinedErrors.length} error(s)).`);
    process.exit(1);
  }

  console.log(
    `\n[AIXSHOP Cloud Run Guard] All ${combinedFiles.length} Cloud Run deployment files passed YAML & contract validation (${combinedWarnings.length} warning(s)).`
  );
}

