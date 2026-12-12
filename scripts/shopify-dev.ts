import { spawn, spawnSync } from 'node:child_process';
import {
  isCompatibleNodeVersion,
  SHOPIFY_CLI_MIN_NODE_MAJOR,
  SHOPIFY_CLI_MIN_NODE_MINOR,
  SHOPIFY_CLI_RECOMMENDED_SPEC,
  validateShopifyCliSetup,
} from '../src/server/config/shopifyCliConfig';

function findShopifyCliExecutable(): { available: boolean; command: string; version: string | null } {
  const probe = spawnSync('shopify', ['version'], {
    encoding: 'utf8',
    timeout: 10_000,
    shell: process.platform === 'win32',
  });
  if (probe.status === 0) {
    return {
      available: true,
      command: 'shopify',
      version: (probe.stdout || '').trim() || null,
    };
  }
  return {
    available: false,
    command: 'shopify',
    version: null,
  };
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check-only');
  const asJson = args.includes('--json');

  const nodeOk = isCompatibleNodeVersion(process.versions.node);
  const setup = validateShopifyCliSetup(process.cwd());
  const cli = findShopifyCliExecutable();

  const report = {
    nodeVersion: process.versions.node,
    nodeCompatible: nodeOk,
    recommendedCli: SHOPIFY_CLI_RECOMMENDED_SPEC,
    shopifyCliInstalled: cli.available,
    shopifyCliVersion: cli.version,
    ...setup,
    readyToLaunch: nodeOk && cli.available && setup.readyForShopifyAppDev,
  };

  if (checkOnly) {
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('=== AIXSHOP Shopify CLI Development Readiness Check ===');
      console.log(`Node.js: v${report.nodeVersion} (compatible >=${SHOPIFY_CLI_MIN_NODE_MAJOR}.${SHOPIFY_CLI_MIN_NODE_MINOR}: ${report.nodeCompatible})`);
      console.log(`Shopify CLI: ${cli.available ? `installed (${cli.version || 'unknown version'})` : `NOT INSTALLED (install: npm install -g ${SHOPIFY_CLI_RECOMMENDED_SPEC})`}`);
      console.log(`shopify.web.toml present: ${setup.files.webTomlPresent}`);
      console.log(`shopify.app.toml present: ${setup.files.appTomlPresent}`);
      console.log(`shopify.app.dev.toml.example present: ${setup.files.devExamplePresent}`);
      console.log(`shopify.app.dev.toml present: ${setup.files.devTomlPresent}`);
      console.log(`shopify.app.dev.toml client_id configured: ${setup.files.devClientIdConfigured}`);
      console.log(`Ready to run \`shopify app dev --config dev\`: ${report.readyToLaunch}`);

      if (setup.warnings.length > 0) {
        console.log('\nWarnings / Prerequisites:');
        for (const w of setup.warnings) {
          console.log(`- ${w}`);
        }
      }
      if (setup.errors.length > 0) {
        console.error('\nErrors:');
        for (const e of setup.errors) {
          console.error(`- ${e}`);
        }
      }
    }

    if (!setup.valid || !nodeOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (!nodeOk) {
    console.error(
      `[AIXSHOP Shopify Dev] Node.js v${process.versions.node} is below the minimum v${SHOPIFY_CLI_MIN_NODE_MAJOR}.${SHOPIFY_CLI_MIN_NODE_MINOR}.0 required by ${SHOPIFY_CLI_RECOMMENDED_SPEC}.`
    );
    process.exitCode = 1;
    return;
  }

  if (!setup.valid) {
    console.error('[AIXSHOP Shopify Dev] Configuration validation failed:');
    for (const err of setup.errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  if (!cli.available) {
    console.error(
      `[AIXSHOP Shopify Dev] Shopify CLI (\`shopify\`) is not installed.\n` +
        `Install the compatible CLI globally or via npx:\n` +
        `  npm install -g ${SHOPIFY_CLI_RECOMMENDED_SPEC}\n` +
        `See docs/SHOPIFY_CLI_DEV_GUIDE.md for full instructions.`
    );
    process.exitCode = 1;
    return;
  }

  // Refuse to launch `shopify app dev` without a dedicated, operator-linked shopify.app.dev.toml
  // so Shopify CLI cannot prompt to create a new app or touch FeedGenius / shopify.app.toml.
  if (!setup.readyForShopifyAppDev) {
    console.error(
      '[AIXSHOP Shopify Dev] Refusing to launch without a configured local `shopify.app.dev.toml`.\n' +
        'Follow these safe setup steps first (never modify FeedGenius without operator review):\n' +
        '  1. cp shopify.app.dev.toml.example shopify.app.dev.toml\n' +
        '  2. Link your operator-approved non-production Dev App:\n' +
        '       shopify app config link --config dev\n' +
        '  3. Re-run: npm run shopify:dev'
    );
    process.exitCode = 1;
    return;
  }

  const passThroughArgs = args.filter((a) => a !== '--json');
  const child = spawn('shopify', ['app', 'dev', '--config', 'dev', ...passThroughArgs], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: process.env,
  });

  const forwardSignal = (signal: NodeJS.Signals) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

main();
