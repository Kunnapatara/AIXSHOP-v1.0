import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  isCompatibleNodeVersion,
  resolveServerPort,
  resolveStartupPort,
  validateShopifyCliSetup,
} from './config/shopifyCliConfig';

const ROOT_DIR = process.cwd();

function writeMinimalRepoFixture(dir: string, overrides: Partial<Record<string, string>> = {}) {
  const defaults: Record<string, string> = {
    'shopify.web.toml': [
      'name = "aixshop-web"',
      'roles = ["frontend", "backend"]',
      'webhooks_path = "/api/shopify/webhooks"',
      '',
      '[commands]',
      'dev = "npm run dev"',
      'build = "npm run build"',
      '',
    ].join('\n'),
    'shopify.app.toml': [
      'name = "aixshop"',
      'application_url = "https://example.com"',
      'embedded = false',
      '',
      '[access_scopes]',
      'scopes = "read_products"',
      '',
      '[auth]',
      'redirect_urls = []',
      '',
      '[webhooks]',
      'api_version = "2026-10"',
      '',
    ].join('\n'),
    'shopify.app.dev.toml.example': [
      'name = "aixshop-dev"',
      'application_url = "https://example.com"',
      'embedded = false',
      '',
      '[build]',
      'automatically_update_urls_on_dev = false',
      '',
      '[access_scopes]',
      'scopes = "read_products"',
      '',
      '[auth]',
      'redirect_urls = ["https://example.com/api/shopify/callback"]',
      '',
      '[webhooks]',
      'api_version = "2026-10"',
      '',
    ].join('\n'),
  };

  for (const [name, content] of Object.entries({ ...defaults, ...overrides })) {
    if (content === undefined) continue;
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
}

describe('Shopify CLI Development Integration Configuration', () => {
  test('resolveServerPort honors PORT > SERVER_PORT > BACKEND_PORT > FRONTEND_PORT > 3000', () => {
    assert.equal(resolveServerPort({}), 3000);
    assert.equal(resolveServerPort({ FRONTEND_PORT: '4100' }), 4100);
    assert.equal(resolveServerPort({ BACKEND_PORT: '4200', FRONTEND_PORT: '4100' }), 4200);
    assert.equal(
      resolveServerPort({ SERVER_PORT: '4300', BACKEND_PORT: '4200', FRONTEND_PORT: '4100' }),
      4300
    );
    assert.equal(
      resolveServerPort({
        PORT: '8080',
        SERVER_PORT: '4300',
        BACKEND_PORT: '4200',
        FRONTEND_PORT: '4100',
      }),
      8080
    );

    // Reject invalid port values safely
    assert.equal(resolveServerPort({ PORT: '', SERVER_PORT: '0', BACKEND_PORT: '65536' }), 3000);
    assert.equal(resolveServerPort({ PORT: '3000abc', SERVER_PORT: '5001' }), 5001);
  });

  test('resolveStartupPort prevents .env PORT from shadowing Shopify CLI SERVER_PORT/BACKEND_PORT', () => {
    // CLI sets SERVER_PORT without PORT; dotenv later populates PORT="3000"
    assert.equal(
      resolveStartupPort(undefined, { PORT: '3000', SERVER_PORT: '44556' }),
      44556
    );
    assert.equal(
      resolveStartupPort('', { PORT: '3000', BACKEND_PORT: '44557' }),
      44557
    );

    // Explicit parent PORT (Cloud Run or CLI PORT) wins
    assert.equal(
      resolveStartupPort('8080', { PORT: '8080', SERVER_PORT: '44556' }),
      8080
    );

    // Standard local dev without CLI vars uses .env PORT
    assert.equal(resolveStartupPort(undefined, { PORT: '3000' }), 3000);
  });

  test('isCompatibleNodeVersion validates >= 22.12.0 for @shopify/cli 5.x', () => {
    assert.equal(isCompatibleNodeVersion('22.12.0'), true);
    assert.equal(isCompatibleNodeVersion('22.23.5'), true);
    assert.equal(isCompatibleNodeVersion('24.0.0'), true);
    assert.equal(isCompatibleNodeVersion('22.11.9'), false);
    assert.equal(isCompatibleNodeVersion('20.19.0'), false);
  });

  test('repository root Shopify CLI configuration files are valid, secret-free, and preserve shopify.app.toml', () => {
    const result = validateShopifyCliSetup(ROOT_DIR);
    assert.equal(result.valid, true, `Unexpected validation errors: ${result.errors.join('; ')}`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.files.webTomlPresent, true);
    assert.equal(result.files.appTomlPresent, true);
    assert.equal(result.files.devExamplePresent, true);

    const appToml = fs.readFileSync(path.join(ROOT_DIR, 'shopify.app.toml'), 'utf8');
    assert.match(appToml, /^name\s*=\s*"aixshop"/m);
    assert.match(appToml, /^application_url\s*=\s*"https:\/\/example\.com"/m);
    assert.match(appToml, /^embedded\s*=\s*false/m);
    assert.match(appToml, /^scopes\s*=\s*"read_products"/m);
    assert.match(appToml, /^api_version\s*=\s*"2026-10"/m);
    assert.doesNotMatch(appToml, /^\s*client_id\s*=/m);

    const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
    assert.match(gitignore, /^shopify\.app\.dev\.toml$/m);
    assert.match(gitignore, /^\.shopify\/$/m);
  });

  test('validateShopifyCliSetup evaluates local shopify.app.dev.toml safely without leaking secrets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aixshop-shopify-cli-test-'));
    try {
      writeMinimalRepoFixture(tmpDir, {
        'shopify.app.dev.toml': [
          'name = "aixshop-dev"',
          'client_id = "ab12cd34ef56ab12cd34ef56ab12cd34"',
          'application_url = "https://example.com"',
          'embedded = false',
          '[build]',
          'automatically_update_urls_on_dev = false',
          '[access_scopes]',
          'scopes = "read_products"',
          '[webhooks]',
          'api_version = "2026-10"',
        ].join('\n'),
      });

      const okRes = validateShopifyCliSetup(tmpDir);
      assert.equal(okRes.valid, true);
      assert.equal(okRes.readyForShopifyAppDev, true);
      assert.equal(okRes.files.devClientIdConfigured, true);
      assert.equal(okRes.warnings.length, 0);

      // automatically_update_urls_on_dev = true triggers FeedGenius isolation reminder
      fs.writeFileSync(
        path.join(tmpDir, 'shopify.app.dev.toml'),
        [
          'name = "aixshop-dev"',
          'client_id = "ab12cd34ef56ab12cd34ef56ab12cd34"',
          '[build]',
          'automatically_update_urls_on_dev = true',
          '[access_scopes]',
          'scopes = "read_products"',
          '[webhooks]',
          'api_version = "2026-10"',
        ].join('\n'),
        'utf8'
      );
      const warnRes = validateShopifyCliSetup(tmpDir);
      assert.equal(warnRes.valid, true);
      assert.equal(warnRes.readyForShopifyAppDev, true);
      assert.ok(warnRes.warnings.some((w) => /FeedGenius/i.test(w)));

      // Placeholder client_id cannot mark readyForShopifyAppDev
      fs.writeFileSync(
        path.join(tmpDir, 'shopify.app.dev.toml'),
        [
          'name = "aixshop-dev"',
          'client_id = "placeholder_client_id"',
          '[access_scopes]',
          'scopes = "read_products"',
          '[webhooks]',
          'api_version = "2026-10"',
        ].join('\n'),
        'utf8'
      );
      const placeholderRes = validateShopifyCliSetup(tmpDir);
      assert.equal(placeholderRes.valid, true);
      assert.equal(placeholderRes.readyForShopifyAppDev, false);

      // Leaked secret fails validation without echoing secret value
      const leakedSecret = 'shpss_never_echo_this_secret_value_123456';
      fs.writeFileSync(
        path.join(tmpDir, 'shopify.app.dev.toml'),
        [
          'name = "aixshop-dev"',
          'client_id = "ab12cd34ef56ab12cd34ef56ab12cd34"',
          `api_secret = "${leakedSecret}"`,
          '[access_scopes]',
          'scopes = "read_products"',
          '[webhooks]',
          'api_version = "2026-10"',
        ].join('\n'),
        'utf8'
      );
      const leakRes = validateShopifyCliSetup(tmpDir);
      assert.equal(leakRes.valid, false);
      assert.equal(leakRes.errors.join(' ').includes(leakedSecret), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('server.ts preserves production env behavior while supporting non-prod dotenv, CLI ports, and clean Vite shutdown', () => {
    const serverTxt = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
    assert.match(serverTxt, /process\.env\.NODE_ENV !== 'production' && process\.env\.NODE_ENV !== 'test'/);
    assert.match(serverTxt, /dotenv\.config\(\)/);
    assert.match(serverTxt, /resolveStartupPort\(inheritedParentPort, process\.env\)/);
    assert.match(serverTxt, /await vite\.close\(\)/);
    assert.match(serverTxt, /closeIdleConnections/);
  });

  test('server.ts restricts Vite allowedHosts to .trycloudflare.com without disabling host validation', () => {
    const serverTxt = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
    assert.match(serverTxt, /allowedHosts:\s*\[\s*'\.trycloudflare\.com'\s*\]/);
    assert.doesNotMatch(serverTxt, /allowedHosts:\s*true/);
  });

  test('runtime Vite middleware serves /, /@vite/client, /src/main.tsx, and /@react-refresh for .trycloudflare.com and rejects untrusted Host with 403', async () => {
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
    });

    const require = createRequire(import.meta.url);
    const tsxLoaderUrl = pathToFileURL(require.resolve('tsx')).href;
    const nodeExec =
      path.basename(process.execPath).toLowerCase().startsWith('node') ? process.execPath : 'node';

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PORT;
    delete env.SERVER_PORT;
    delete env.BACKEND_PORT;
    delete env.FRONTEND_PORT;
    delete env.DISABLE_HMR;
    env.NODE_ENV = 'development';
    env.PORT = String(freePort);

    const child = spawn(nodeExec, ['--import', tsxLoaderUrl, 'server.ts'], {
      cwd: ROOT_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let logs = '';
    child.stdout.on('data', (chunk) => {
      logs += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      logs += chunk.toString();
    });

    const requestWithHost = (
      reqPath: string,
      hostHeader: string,
      accept = '*/*'
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: freePort,
            path: reqPath,
            method: 'GET',
            headers: {
              Host: hostHeader,
              Accept: accept,
            },
          },
          (res) => {
            let body = '';
            res.on('data', (d) => {
              body += d.toString();
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          }
        );
        req.on('error', reject);
        req.end();
      });

    try {
      let ready = false;
      for (let i = 0; i < 60; i++) {
        try {
          const health = await requestWithHost('/api/health/live', `127.0.0.1:${freePort}`);
          if (health.status === 200) {
            ready = true;
            break;
          }
        } catch {
          // wait for server startup
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(ready, true, `server.ts did not become ready on port ${freePort}. Logs:\n${logs}`);

      const tunnelHost = 'shopify-cli-tunnel-verify.trycloudflare.com';

      const rootRes = await requestWithHost('/', tunnelHost, 'text/html');
      assert.equal(rootRes.status, 200, `GET / via tunnel host failed: ${rootRes.status}`);
      assert.match(rootRes.body, /\/src\/main\.tsx/);

      const viteClientRes = await requestWithHost('/@vite/client', tunnelHost);
      assert.equal(viteClientRes.status, 200, `GET /@vite/client via tunnel host returned ${viteClientRes.status}`);

      const mainTsxRes = await requestWithHost('/src/main.tsx', tunnelHost);
      assert.equal(mainTsxRes.status, 200, `GET /src/main.tsx via tunnel host returned ${mainTsxRes.status}`);

      const reactRefreshRes = await requestWithHost('/@react-refresh', tunnelHost);
      assert.equal(reactRefreshRes.status, 200, `GET /@react-refresh via tunnel host returned ${reactRefreshRes.status}`);

      const localMainRes = await requestWithHost('/src/main.tsx', `127.0.0.1:${freePort}`);
      assert.equal(localMainRes.status, 200, `GET /src/main.tsx via localhost failed: ${localMainRes.status}`);

      const blockedRes = await requestWithHost('/src/main.tsx', 'untrusted-rebinding.example.com');
      assert.equal(blockedRes.status, 403, `Untrusted Host should remain blocked with 403, got ${blockedRes.status}`);
    } finally {
      const exitPromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        child.once('exit', (code) => resolve(code));
      });
      child.kill('SIGTERM');
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0, `Expected clean exit 0 on SIGTERM, got ${exitCode}. Logs:\n${logs}`);
    }
  });

  test('scripts/shopify-dev.ts --check-only --json reports readiness cleanly', () => {
    const tsxBin = path.join(ROOT_DIR, 'node_modules/.bin/tsx');
    const proc = spawnSync(tsxBin, ['scripts/shopify-dev.ts', '--check-only', '--json'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(proc.status, 0, `shopify:check failed: ${proc.stderr}`);
    const parsed = JSON.parse(proc.stdout);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.files.webTomlPresent, true);
    assert.equal(parsed.files.appTomlPresent, true);
    assert.equal(parsed.files.devExamplePresent, true);
  });
});
