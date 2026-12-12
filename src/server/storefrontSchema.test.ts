import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { MemoryRepository } from './db/memoryRepository';
import { createAuthRoutes } from './routes/authRoutes';
import { createShopifyStorefrontRoutes } from './routes/shopifyStorefrontRoutes';
import { csrfProtection } from './middleware/auth';
import { encryptCredential } from './security/encryption';
import { hashSessionToken } from './security/tokens';
import {
  extractJsonLdScripts,
  inspectHtmlForPreflight,
  verifyHtmlAgainstShopifyProduct,
} from '../domain/storefront/jsonLdInspector';
import { ShopifyLiveProductReference } from '../domain/storefront/schemaTypes';
import { fetchPublicStorefrontHtml, isBlockedIpAddress } from './shopify/storefrontFetch';
import { buildStorefrontExtensionLinks } from './shopify/storefrontSchemaService';
import { isValidShopifyThemeEditorUrl } from '../domain/validation/shopify';

const ROOT_DIR = process.cwd();
const LIQUID_BLOCK_PATH = path.resolve(
  ROOT_DIR,
  'extensions/aixshop-structured-data/blocks/product-schema.liquid'
);

/**
 * Lightweight, deterministic Shopify Liquid subset evaluator created specifically
 * to verify /extensions/aixshop-structured-data/blocks/product-schema.liquid against fixtures.
 */
function renderProductSchemaLiquid(templateSource: string, ctx: Record<string, any>): string {
  const withoutSchema = templateSource.replace(/\{%\s*schema\s*%\}[\s\S]*?\{%\s*endschema\s*%\}/g, '');

  function resolvePath(scope: Record<string, any>, rawExpr: string): any {
    const trimmed = rawExpr.trim();
    if (trimmed === 'blank' || trimmed === 'nil' || trimmed === 'null' || trimmed === 'empty') return '';
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
    if (
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      return trimmed.slice(1, -1);
    }
    const parts = trimmed.split('.');
    let cur: any = scope;
    for (const p of parts) {
      if (cur === null || cur === undefined) return undefined;
      if (p === 'size' && (Array.isArray(cur) || typeof cur === 'string')) {
        cur = cur.length;
      } else if (p === 'first' && Array.isArray(cur)) {
        cur = cur[0];
      } else {
        cur = cur[p];
      }
    }
    return cur;
  }

  function applyFilter(val: any, filterExpr: string, scope: Record<string, any>): any {
    const colonIdx = filterExpr.indexOf(':');
    const name = (colonIdx === -1 ? filterExpr : filterExpr.slice(0, colonIdx)).trim();
    const argRaw = colonIdx === -1 ? '' : filterExpr.slice(colonIdx + 1).trim();

    switch (name) {
      case 'default': {
        const fb = resolvePath(scope, argRaw);
        return val === undefined || val === null || val === '' || val === false ? fb : val;
      }
      case 'append':
        return `${val ?? ''}${resolvePath(scope, argRaw) ?? ''}`;
      case 'remove': {
        const target = String(resolvePath(scope, argRaw) ?? '');
        return String(val ?? '').split(target).join('');
      }
      case 'replace': {
        const args = argRaw.split(',').map(s => String(resolvePath(scope, s.trim()) ?? ''));
        return String(val ?? '').split(args[0]).join(args[1] ?? '');
      }
      case 'strip':
        return String(val ?? '').trim();
      case 'strip_html':
        return String(val ?? '').replace(/<[^>]+>/g, '');
      case 'truncate': {
        const max = Number(resolvePath(scope, argRaw) || 50);
        const s = String(val ?? '');
        return s.length > max ? `${s.slice(0, Math.max(0, max - 3))}...` : s;
      }
      case 'downcase':
        return String(val ?? '').toLowerCase();
      case 'plus':
        return Number(val || 0) + Number(resolvePath(scope, argRaw) || 0);
      case 'divided_by': {
        const d = Number(resolvePath(scope, argRaw) || 1);
        return Math.floor(Number(val || 0) / d);
      }
      case 'modulo': {
        const d = Number(resolvePath(scope, argRaw) || 1);
        return Number(val || 0) % d;
      }
      case 'image_url':
        return val ? String(val) : '';
      case 'json':
        return JSON.stringify(val ?? null);
      default:
        return val;
    }
  }

  function evalExpression(expr: string, scope: Record<string, any>): any {
    // Split pipes outside quotes
    const parts: string[] = [];
    let current = '';
    let quote: string | null = null;
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i];
      if ((ch === '"' || ch === "'") && expr[i - 1] !== '\\') {
        quote = quote === ch ? null : quote === null ? ch : quote;
      }
      if (ch === '|' && !quote) {
        parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) parts.push(current.trim());

    let val = resolvePath(scope, parts[0] || '');
    for (let i = 1; i < parts.length; i++) {
      val = applyFilter(val, parts[i], scope);
    }
    return val;
  }

  function evalCondition(condStr: string, scope: Record<string, any>): boolean {
    if (/\s+and\s+/.test(condStr)) {
      return condStr.split(/\s+and\s+/).every(sub => evalCondition(sub, scope));
    }
    if (/\s+or\s+/.test(condStr)) {
      return condStr.split(/\s+or\s+/).some(sub => evalCondition(sub, scope));
    }

    const opMatch = condStr.match(/^(.+?)\s+(==|!=|<=|>=|<|>|contains)\s+(.+)$/);
    if (opMatch) {
      const left = evalExpression(opMatch[1], scope);
      const op = opMatch[2];
      const rightRaw = opMatch[3].trim();
      const right = evalExpression(rightRaw, scope);

      if (op === 'contains') {
        return String(left ?? '').includes(String(right ?? ''));
      }
      if (op === '==') {
        if (rightRaw === 'blank') return left === undefined || left === null || String(left).trim() === '';
        return left == right;
      }
      if (op === '!=') {
        if (rightRaw === 'blank') return !(left === undefined || left === null || String(left).trim() === '');
        return left != right;
      }
      if (op === '<') return Number(left) < Number(right);
      if (op === '<=') return Number(left) <= Number(right);
      if (op === '>') return Number(left) > Number(right);
      if (op === '>=') return Number(left) >= Number(right);
    }

    const val = evalExpression(condStr, scope);
    return Boolean(val) && val !== '';
  }

  interface Token {
    type: 'text' | 'output' | 'tag';
    raw: string;
    trimLeft: boolean;
    trimRight: boolean;
  }

  const tokens: Token[] = [];
  const tokenRe = /(\{\{-?[\s\S]*?-?\}\}|\{%-?[\s\S]*?-?%\})/g;
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(withoutSchema)) !== null) {
    if (m.index > lastIndex) {
      tokens.push({
        type: 'text',
        raw: withoutSchema.slice(lastIndex, m.index),
        trimLeft: false,
        trimRight: false,
      });
    }
    const seg = m[1];
    if (seg.startsWith('{{')) {
      tokens.push({
        type: 'output',
        trimLeft: seg.startsWith('{{-'),
        trimRight: seg.endsWith('-}}'),
        raw: seg.replace(/^\{\{-?\s*/, '').replace(/\s*-?\}\}$/, ''),
      });
    } else {
      tokens.push({
        type: 'tag',
        trimLeft: seg.startsWith('{%-'),
        trimRight: seg.endsWith('-%}'),
        raw: seg.replace(/^\{%-?\s*/, '').replace(/\s*-?%\}$/, ''),
      });
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < withoutSchema.length) {
    tokens.push({
      type: 'text',
      raw: withoutSchema.slice(lastIndex),
      trimLeft: false,
      trimRight: false,
    });
  }

  // Apply Liquid whitespace control cleanly
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].trimLeft && i > 0 && tokens[i - 1].type === 'text') {
      tokens[i - 1].raw = tokens[i - 1].raw.replace(/\s+$/, '');
    }
    if (tokens[i].trimRight && i + 1 < tokens.length && tokens[i + 1].type === 'text') {
      tokens[i + 1].raw = tokens[i + 1].raw.replace(/^\s+/, '');
    }
  }

  function findMatchingEnd(startIdx: number, openPrefix: string, closeTag: string): number {
    let depth = 1;
    for (let i = startIdx + 1; i < tokens.length; i++) {
      if (tokens[i].type !== 'tag') continue;
      const r = tokens[i].raw;
      if (new RegExp(`^${openPrefix}\\b`).test(r)) depth++;
      else if (r === closeTag) {
        depth--;
        if (depth === 0) return i;
      }
    }
    throw new Error(`Unclosed Liquid tag ${openPrefix} at token ${startIdx}`);
  }

  function execRange(start: number, end: number, scope: Record<string, any>): string {
    let out = '';
    for (let i = start; i < end; i++) {
      const tok = tokens[i];
      if (tok.type === 'text') {
        out += tok.raw;
        continue;
      }
      if (tok.type === 'output') {
        const val = evalExpression(tok.raw, scope);
        out += val === undefined || val === null ? '' : String(val);
        continue;
      }

      const tag = tok.raw;
      if (tag.startsWith('assign ')) {
        const eqIdx = tag.indexOf('=');
        const varName = tag.slice(7, eqIdx).trim();
        const expr = tag.slice(eqIdx + 1).trim();
        scope[varName] = evalExpression(expr, scope);
      } else if (tag.startsWith('if ') || tag.startsWith('unless ')) {
        const isUnless = tag.startsWith('unless ');
        const openKind = isUnless ? 'unless' : 'if';
        const endKind = isUnless ? 'endunless' : 'endif';
        const endIdx = findMatchingEnd(i, openKind, endKind);

        // Collect branches at depth 0
        const branches: Array<{ cond: string | null; start: number; end: number }> = [];
        let branchStart = i + 1;
        let branchCond: string | null = tag.replace(/^(if|unless)\s+/, '');
        let depth = 0;
        for (let j = i + 1; j < endIdx; j++) {
          if (tokens[j].type === 'tag') {
            const inner = tokens[j].raw;
            if (new RegExp(`^${openKind}\\b`).test(inner)) depth++;
            else if (inner === endKind) depth--;
            else if (depth === 0 && !isUnless && (inner.startsWith('elsif ') || inner === 'else')) {
              branches.push({ cond: branchCond, start: branchStart, end: j });
              branchCond = inner === 'else' ? null : inner.slice(6);
              branchStart = j + 1;
            }
          }
        }
        branches.push({ cond: branchCond, start: branchStart, end: endIdx });

        for (const br of branches) {
          const matched =
            br.cond === null
              ? true
              : isUnless
              ? !evalCondition(br.cond, scope)
              : evalCondition(br.cond, scope);
          if (matched) {
            out += execRange(br.start, br.end, scope);
            break;
          }
        }
        i = endIdx;
      } else if (tag.startsWith('for ')) {
        const mFor = tag.match(/^for\s+([a-zA-Z0-9_]+)\s+in\s+([^\s]+)$/);
        if (!mFor) throw new Error(`Unsupported for tag: ${tag}`);
        const itemVar = mFor[1];
        const list = evalExpression(mFor[2], scope);
        const endIdx = findMatchingEnd(i, 'for', 'endfor');
        if (Array.isArray(list)) {
          for (let idx = 0; idx < list.length; idx++) {
            const childScope = {
              ...scope,
              [itemVar]: list[idx],
              forloop: {
                first: idx === 0,
                last: idx === list.length - 1,
                index: idx + 1,
                index0: idx,
              },
            };
            out += execRange(i + 1, endIdx, childScope);
            // Propagate outer assignments done inside loop
            for (const key of Object.keys(scope)) {
              if (key !== itemVar && key !== 'forloop' && key in childScope) {
                scope[key] = childScope[key];
              }
            }
          }
        }
        i = endIdx;
      }
    }
    return out;
  }

  return execRange(0, tokens.length, { ...ctx });
}

describe('Phase 1: Shopify Storefront Structured Data (Theme App Extension + Backend + Security)', () => {
  describe('1. Shopify App & Theme App Extension Configuration', () => {
    test('configures Theme App Extension App Embed (head) safely with read_products only and no secrets', () => {
      const appToml = fs.readFileSync(path.resolve(ROOT_DIR, 'shopify.app.toml'), 'utf8');
      const extToml = fs.readFileSync(
        path.resolve(ROOT_DIR, 'extensions/aixshop-structured-data/shopify.extension.toml'),
        'utf8'
      );
      const localeDefault = fs.readFileSync(
        path.resolve(ROOT_DIR, 'extensions/aixshop-structured-data/locales/en.default.json'),
        'utf8'
      );
      const localeSchema = JSON.parse(
        fs.readFileSync(
          path.resolve(ROOT_DIR, 'extensions/aixshop-structured-data/locales/en.default.schema.json'),
          'utf8'
        )
      );
      const liquid = fs.readFileSync(LIQUID_BLOCK_PATH, 'utf8');

      assert.match(appToml, /scopes\s*=\s*"read_products"/);
      assert.doesNotMatch(appToml, /write_themes|write_products|shpat_|api_secret/i);
      assert.match(extToml, /type\s*=\s*"theme"/);
      assert.equal(localeDefault.trim(), '{}');
      assert.equal(localeSchema.blocks.product_schema.name, 'AIXSHOP Product Structured Data');

      const schemaMatch = liquid.match(/\{%\s*schema\s*%\}([\s\S]*?)\{%\s*endschema\s*%\}/);
      assert.ok(schemaMatch, 'Liquid block must contain {% schema %} definition');
      const schemaJson = JSON.parse(schemaMatch[1]);
      assert.equal(schemaJson.target, 'head');
      assert.deepEqual(schemaJson.enabled_on?.templates, ['product']);
      assert.deepEqual(schemaJson.settings, []);
    });
  });

  describe('2. Liquid App Embed Output & Schema Escaping Verification', () => {
    const liquidTemplate = fs.readFileSync(LIQUID_BLOCK_PATH, 'utf8');

    test('renders nothing on non-product pages (index / collection) or blank product', () => {
      const indexOut = renderProductSchemaLiquid(liquidTemplate, {
        request: { page_type: 'index' },
        product: null,
        shop: { url: 'https://test-shop.myshopify.com', currency: 'USD' },
        cart: { currency: { iso_code: 'USD' } },
      });
      assert.equal(indexOut.trim(), '');

      const collectionOut = renderProductSchemaLiquid(liquidTemplate, {
        request: { page_type: 'collection' },
        product: { id: 1, title: 'Ignored' },
        shop: { url: 'https://test-shop.myshopify.com', currency: 'USD' },
      });
      assert.equal(collectionOut.trim(), '');

      const noVariantsHtml = renderProductSchemaLiquid(liquidTemplate, {
        request: { page_type: 'product' },
        shop: { url: 'https://test-shop.myshopify.com', currency: 'USD' },
        cart: { currency: { iso_code: 'USD' } },
        product: {
          id: 9000,
          title: 'Draft Preview Item',
          url: '/products/draft-preview-item',
          description: '',
          vendor: '',
          featured_image: null,
          has_only_default_variant: false,
          variants: [],
        },
      });
      const noVariantsScripts = extractJsonLdScripts(noVariantsHtml);
      assert.equal(noVariantsScripts.length, 1);
      assert.equal(noVariantsScripts[0].parseError, null);
      assert.equal((noVariantsScripts[0].parsed as Record<string, any>)['@type'], 'Product');
      assert.equal((noVariantsScripts[0].parsed as Record<string, any>).offers, undefined);
    });

    test('renders single-variant Product JSON-LD with USD cents formatting, GTIN-13, SKU, and zero internal metadata', () => {
      const html = renderProductSchemaLiquid(liquidTemplate, {
        request: { page_type: 'product' },
        shop: { url: 'https://nordic-gear.myshopify.com', currency: 'USD' },
        cart: { currency: { iso_code: 'USD' } },
        product: {
          id: 9001,
          title: 'Trail </script><script>alert(1)</script> Bottle',
          url: '/products/trail-bottle',
          description: '<p>Insulated stainless <b>water bottle</b>.</p>',
          vendor: 'Nordic Gear',
          featured_image: '//cdn.shopify.com/s/files/1/bottle.jpg',
          has_only_default_variant: true,
          selected_or_first_available_variant: {
            id: 4001,
            title: 'Default Title',
            url: '/products/trail-bottle?variant=4001',
            sku: 'NG-BOT-01',
            barcode: '0123456789012',
            price: 1905,
            available: true,
          },
          variants: [
            {
              id: 4001,
              title: 'Default Title',
              url: '/products/trail-bottle?variant=4001',
              sku: 'NG-BOT-01',
              barcode: '0123456789012',
              price: 1905,
              available: true,
            },
          ],
          options_with_values: [{ name: 'Title' }],
        },
      });

      assert.doesNotMatch(html, /<\/script><script>alert/i, 'Must escape </ inside JSON-LD values');
      const scripts = extractJsonLdScripts(html);
      assert.equal(scripts.length, 1);
      assert.equal(scripts[0].id, 'aixshop-product-schema');
      assert.equal(scripts[0].parseError, null);

      const json = scripts[0].parsed as Record<string, any>;
      assert.equal(json['@type'], 'Product');
      assert.equal(json.name, 'Trail </script><script>alert(1)</script> Bottle');
      assert.equal(json.description, 'Insulated stainless water bottle.');
      assert.equal(json.image, 'https://cdn.shopify.com/s/files/1/bottle.jpg');
      assert.equal(json.sku, 'NG-BOT-01');
      assert.equal(json.gtin13, '0123456789012');
      assert.equal(json.offers.price, '19.05');
      assert.equal(json.offers.priceCurrency, 'USD');
      assert.equal(json.offers.availability, 'https://schema.org/InStock');
      assert.equal((json as any).aixshopValidation, undefined);
    });

    test('renders JPY zero-decimal price, OutOfStock availability, and omits null SKU and non-numeric barcode', () => {
      const html = renderProductSchemaLiquid(liquidTemplate, {
        request: { page_type: 'product' },
        shop: { url: 'https://tokyo-studio.myshopify.com', currency: 'JPY' },
        cart: { currency: { iso_code: 'JPY' } },
        product: {
          id: 9002,
          title: 'Ceramic Tea Cup',
          url: '/products/tea-cup',
          description: '',
          vendor: '',
          featured_image: null,
          has_only_default_variant: true,
          variants: [
            {
              id: 5001,
              title: 'Default Title',
              url: '/products/tea-cup?variant=5001',
              sku: '   ',
              barcode: 'NOT-A-GTIN-123',
              price: 250000, // 2500 JPY in Shopify cents
              available: false,
            },
          ],
        },
      });

      const scripts = extractJsonLdScripts(html);
      assert.equal(scripts.length, 1);
      assert.equal(scripts[0].parseError, null);
      const json = scripts[0].parsed as Record<string, any>;
      assert.equal(json.offers.price, '2500');
      assert.equal(json.offers.priceCurrency, 'JPY');
      assert.equal(json.offers.availability, 'https://schema.org/OutOfStock');
      assert.equal(json.sku, undefined);
      assert.equal(json.gtin8, undefined);
      assert.equal(json.gtin12, undefined);
      assert.equal(json.gtin13, undefined);
      assert.equal(json.gtin14, undefined);
      assert.equal(json.brand, undefined);
      assert.equal(json.description, undefined);
    });

    test('renders multi-variant ProductGroup with variesBy, hasVariant array, and GTIN-8/12/14 lengths', () => {
      const html = renderProductSchemaLiquid(liquidTemplate, {
        request: { page_type: 'product' },
        shop: { url: 'https://alpine-apparel.myshopify.com', currency: 'EUR' },
        cart: { currency: { iso_code: 'EUR' } },
        product: {
          id: 7788,
          title: 'Merino Jacket',
          url: '/products/merino-jacket',
          description: 'Lightweight merino wool shell.',
          vendor: 'Alpine Apparel',
          featured_image: 'https://cdn.shopify.com/jacket.jpg',
          has_only_default_variant: false,
          options_with_values: [{ name: 'Color' }, { name: 'Size' }],
          variants: [
            {
              id: 801,
              title: 'Navy / S',
              url: '/products/merino-jacket?variant=801',
              sku: 'MJ-NV-S',
              barcode: '12345678', // gtin8
              price: 12900,
              available: true,
            },
            {
              id: 802,
              title: 'Slate / M',
              url: '/products/merino-jacket?variant=802',
              sku: 'MJ-SL-M',
              barcode: '012345678905', // gtin12
              price: 13550,
              available: false,
            },
            {
              id: 803,
              title: 'Moss / L',
              url: '/products/merino-jacket?variant=803',
              sku: 'MJ-MS-L',
              barcode: '12345678901234', // gtin14
              price: 14000,
              available: true,
            },
          ],
        },
      });

      const scripts = extractJsonLdScripts(html);
      assert.equal(scripts.length, 1);
      assert.equal(scripts[0].parseError, null);

      const json = scripts[0].parsed as Record<string, any>;
      assert.equal(json['@type'], 'ProductGroup');
      assert.equal(json.productGroupID, '7788');
      assert.deepEqual(json.variesBy, ['https://schema.org/color', 'https://schema.org/size']);
      assert.equal(json.hasVariant.length, 3);
      assert.equal(json.hasVariant[0].gtin8, '12345678');
      assert.equal(json.hasVariant[0].offers.price, '129.00');
      assert.equal(json.hasVariant[0].offers.availability, 'https://schema.org/InStock');
      assert.equal(json.hasVariant[1].gtin12, '012345678905');
      assert.equal(json.hasVariant[1].offers.price, '135.50');
      assert.equal(json.hasVariant[1].offers.availability, 'https://schema.org/OutOfStock');
      assert.equal(json.hasVariant[2].gtin14, '12345678901234');
      assert.equal(json.hasVariant[2].offers.price, '140.00');
    });
  });

  describe('3. JSON-LD Preflight Inspector & Verification Logic', () => {
    const sampleRef: ShopifyLiveProductReference = {
      id: 'gid://shopify/Product/1001',
      handle: 'wool-runner',
      title: 'Wool Runner',
      vendor: 'Solstice',
      productUrl: 'https://solstice-store.myshopify.com/products/wool-runner',
      currencyCode: 'USD',
      variants: [
        {
          id: 'gid://shopify/ProductVariant/2001',
          title: 'Charcoal / 9',
          sku: 'WR-CH-9',
          barcode: '0123456789012',
          price: '98.00',
          currencyCode: 'USD',
          availableForSale: true,
        },
      ],
    };

    test('classifies NO_EXISTING_SCHEMA, VALID_EXISTING_SCHEMA, INVALID_EXISTING_SCHEMA, and CONFLICTING_SCHEMA accurately', () => {
      const noSchema = inspectHtmlForPreflight(
        '<html><head><script type="application/ld+json">{"@type":"Organization","name":"Solstice"}</script></head></html>',
        sampleRef
      );
      assert.equal(noSchema.existingClassification, 'NO_EXISTING_SCHEMA');

      const validGraph = inspectHtmlForPreflight(
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'Product',
              name: 'Wool Runner',
              url: 'https://solstice-store.myshopify.com/products/wool-runner',
              sku: 'WR-CH-9',
              gtin13: '0123456789012',
              offers: {
                '@type': 'Offer',
                price: '98.00',
                priceCurrency: 'USD',
                availability: 'https://schema.org/InStock',
              },
            },
          ],
        })}</script></head></html>`,
        sampleRef
      );
      assert.equal(validGraph.existingClassification, 'VALID_EXISTING_SCHEMA');

      const invalidJson = inspectHtmlForPreflight(
        '<html><head><script type="application/ld+json">{ bad json</script></head></html>',
        sampleRef
      );
      assert.equal(invalidJson.existingClassification, 'INVALID_EXISTING_SCHEMA');

      const conflictingPrice = inspectHtmlForPreflight(
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: 'Wool Runner',
          offers: {
            '@type': 'Offer',
            price: '79.00',
            priceCurrency: 'USD',
            availability: 'https://schema.org/InStock',
          },
        })}</script></head></html>`,
        sampleRef
      );
      assert.equal(conflictingPrice.existingClassification, 'CONFLICTING_SCHEMA');
    });

    test('verifies #aixshop-product-schema against live Shopify Admin data, detects Shopify Markets currency difference, and confirms removal', () => {
      const matchingHtml = `<html><head><script type="application/ld+json" id="aixshop-product-schema">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: 'Wool Runner',
        url: 'https://solstice-store.myshopify.com/products/wool-runner?variant=2001',
        sku: 'WR-CH-9',
        gtin13: '0123456789012',
        offers: {
          '@type': 'Offer',
          url: 'https://solstice-store.myshopify.com/products/wool-runner?variant=2001',
          price: '98.0',
          priceCurrency: 'USD',
          availability: 'https://schema.org/InStock',
        },
      })}</script></head></html>`;

      const verified = verifyHtmlAgainstShopifyProduct({
        html: matchingHtml,
        targetUrl: sampleRef.productUrl,
        reference: sampleRef,
        mode: 'activation',
      });
      assert.equal(verified.outcome, 'live_storefront_verified');
      assert.equal(verified.matchesShopifyAdminData, true);
      assert.match(verified.outcomeBoundaryNotice.googleRichResults, /NOT guaranteed/i);

      const marketsHtml = matchingHtml.replace('"USD"', '"EUR"').replace('"98.0"', '"91.00"');
      const marketsRes = verifyHtmlAgainstShopifyProduct({
        html: marketsHtml,
        targetUrl: sampleRef.productUrl,
        reference: sampleRef,
        mode: 'activation',
      });
      assert.equal(marketsRes.marketsCurrencyDifferenceDetected, true);
      assert.ok(marketsRes.warnings.some(w => /Markets/i.test(w)));

      const removedRes = verifyHtmlAgainstShopifyProduct({
        html: '<html><head></head><body>No AIXSHOP script</body></html>',
        targetUrl: sampleRef.productUrl,
        reference: sampleRef,
        mode: 'removal',
      });
      assert.equal(removedRes.outcome, 'deactivated_confirmed');

      const stillPresentRemoval = verifyHtmlAgainstShopifyProduct({
        html: matchingHtml,
        targetUrl: sampleRef.productUrl,
        reference: sampleRef,
        mode: 'removal',
      });
      assert.equal(stillPresentRemoval.outcome, 'failed');
    });
  });

  describe('4. SSRF Protection & Public Storefront Fetcher Hardening', () => {
    test('blocks private IPv4/IPv6 ranges, cloud metadata endpoints, untrusted hosts, redirects, non-HTML, oversized responses, password gates, and bot blocks', async () => {
      assert.equal(isBlockedIpAddress('127.0.0.1'), true);
      assert.equal(isBlockedIpAddress('10.20.30.40'), true);
      assert.equal(isBlockedIpAddress('172.16.5.4'), true);
      assert.equal(isBlockedIpAddress('192.168.1.55'), true);
      assert.equal(isBlockedIpAddress('100.64.0.1'), true);
      assert.equal(isBlockedIpAddress('169.254.169.254'), true);
      assert.equal(isBlockedIpAddress('::1'), true);
      assert.equal(isBlockedIpAddress('fc00::1'), true);
      assert.equal(isBlockedIpAddress('fe80::1'), true);
      assert.equal(isBlockedIpAddress('::ffff:127.0.0.1'), true);
      assert.equal(isBlockedIpAddress('::ffff:169.254.169.254'), true);
      assert.equal(isBlockedIpAddress('23.227.38.65'), false);

      const allowedHosts = new Set(['shop-ok.myshopify.com']);
      const publicDns = async () => [{ address: '23.227.38.65', family: 4 }];

      // HTTP / localhost / untrusted / private DNS
      const httpBlock = await fetchPublicStorefrontHtml('http://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
      });
      assert.equal(httpBlock.fetchStatus, 'ssrf_blocked');

      const metaBlock = await fetchPublicStorefrontHtml('https://metadata.google.internal/computeMetadata/v1/', {
        allowedHosts: new Set(['metadata.google.internal']),
        customDnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      });
      assert.equal(metaBlock.fetchStatus, 'ssrf_blocked');

      const privateDnsBlock = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
      });
      assert.equal(privateDnsBlock.fetchStatus, 'ssrf_blocked');

      // Redirect to untrusted domain
      const badRedirect = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        customFetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example.com/steal' },
          })) as any,
      });
      assert.equal(badRedirect.fetchStatus, 'ssrf_blocked');

      // Redirect > 3 hops
      const loopRedirect = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        customFetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://shop-ok.myshopify.com/products/x' },
          })) as any,
      });
      assert.equal(loopRedirect.fetchStatus, 'http_error');

      // Password redirect
      const pwdRedirect = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        customFetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://shop-ok.myshopify.com/password' },
          })) as any,
      });
      assert.equal(pwdRedirect.fetchStatus, 'password_protected');

      // Non-HTML
      const nonHtml = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        customFetch: (async () =>
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as any,
      });
      assert.equal(nonHtml.fetchStatus, 'non_html');

      // > 2 MB size cap
      const oversized = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        maxBytes: 1024,
        customFetch: (async () =>
          new Response(`<html>${'a'.repeat(2048)}</html>`, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })) as any,
      });
      assert.equal(oversized.fetchStatus, 'size_limit');

      // Bot challenge / CAPTCHA
      const botChallenge = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        customFetch: (async () =>
          new Response('<html><body>cf-challenge /cdn-cgi/challenge-platform</body></html>', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          })) as any,
      });
      assert.equal(botChallenge.fetchStatus, 'bot_blocked');

      // Timeout
      const timeoutRes = await fetchPublicStorefrontHtml('https://shop-ok.myshopify.com/products/x', {
        allowedHosts,
        customDnsLookup: publicDns,
        timeoutMs: 25,
        customFetch: ((_url: any, init: any) =>
          new Promise((_res, rej) => {
            init?.signal?.addEventListener('abort', () => {
              const e: any = new Error('The operation was aborted');
              e.name = 'AbortError';
              rej(e);
            });
          })) as any,
      });
      assert.equal(timeoutRes.fetchStatus, 'timeout');
    });
  });

  describe('5. Backend API Routes, Consent Separation, Persistence, RBAC & Tenant Isolation', () => {
    const SHOP_DOMAIN = 'solstice-storefront.myshopify.com';
    const SECRET_TOKEN = 'shpat_secret_never_expose_998877';

    let repo: MemoryRepository;
    let server: http.Server;
    let baseUrl: string;
    let mockStorefrontHtmlByUrl: Record<string, { status: number; body: string; headers?: Record<string, string> }> = {};
    let mockLivePrice = '120.00';
    let mockLiveAvailable = true;
    const prevEnv: Record<string, string | undefined> = {};

    before(async () => {
      for (const k of [
        'SHOPIFY_TOKEN_ENCRYPTION_KEY',
        'SHOPIFY_API_KEY',
        'SHOPIFY_THEME_APP_EXTENSION_UUID',
        'SHOPIFY_THEME_APP_EXTENSION_UID',
        'SHOPIFY_THEME_APP_EXTENSION_HANDLE',
      ]) {
        prevEnv[k] = process.env[k];
      }
      process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
      process.env.SHOPIFY_API_KEY = '4f9f6772986151b160e59ae5d34ba8dd';
      delete process.env.SHOPIFY_THEME_APP_EXTENSION_UUID;
      delete process.env.SHOPIFY_THEME_APP_EXTENSION_UID;
      process.env.SHOPIFY_THEME_APP_EXTENSION_HANDLE = 'product-schema';

      repo = new MemoryRepository(false);
      const app = express();
      app.use(express.json());
      app.use(cookieParser());
      app.use(csrfProtection);
      app.use('/api/auth', createAuthRoutes(repo));

      const mockFetch = (async (input: any) => {
        const url = String(input);
        if (url.includes('/admin/api/') && url.endsWith('/graphql.json')) {
          return new Response(
            JSON.stringify({
              data: {
                shop: {
                  myshopifyDomain: SHOP_DOMAIN,
                  currencyCode: 'USD',
                  primaryDomain: { host: SHOP_DOMAIN, url: `https://${SHOP_DOMAIN}` },
                },
                products: {
                  edges: [
                    {
                      node: {
                        id: 'gid://shopify/Product/101',
                        handle: 'merino-coat',
                        title: 'Merino Coat',
                        vendor: 'Solstice',
                        status: 'ACTIVE',
                        onlineStoreUrl: `https://${SHOP_DOMAIN}/products/merino-coat`,
                        variants: {
                          edges: [
                            {
                              node: {
                                id: 'gid://shopify/ProductVariant/501',
                                title: 'Default Title',
                                sku: 'MC-01',
                                barcode: '0123456789012',
                                price: mockLivePrice,
                                inventoryQuantity: mockLiveAvailable ? 7 : 0,
                                availableForSale: mockLiveAvailable,
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        const entry = mockStorefrontHtmlByUrl[url];
        if (entry) {
          return new Response(entry.body, {
            status: entry.status,
            headers: { 'content-type': 'text/html', ...(entry.headers || {}) },
          });
        }
        return new Response('<html><body>Not Found</body></html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch;

      app.use(
        '/api/shopify/storefront',
        createShopifyStorefrontRoutes(repo, {
          customFetch: mockFetch,
          customDnsLookup: async () => [{ address: '23.227.38.65', family: 4 }],
        })
      );

      server = http.createServer(app);
      await new Promise<void>(resolve => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    beforeEach(() => {
      mockStorefrontHtmlByUrl = {};
      mockLivePrice = '120.00';
      mockLiveAvailable = true;
    });

    after(async () => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    });

    function extractCookie(res: Response): string {
      const raw = res.headers.get('set-cookie') || '';
      const m = raw.match(/aixshop_session=([^;]+)/);
      return m?.[1] || '';
    }

    async function registerAndConnect(label: string, connectShop = true) {
      const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({
          email: `sf-${label}-${crypto.randomBytes(3).toString('hex')}@example.test`,
          password: 'StrongPassword!2026',
          fullName: `Merchant ${label}`,
          workspaceName: `Store ${label}`,
        }),
      });
      assert.equal(reg.status, 201);
      const regBody = await reg.json();
      const cookie = extractCookie(reg);

      const store = await repo.getStoreByWorkspace(regBody.workspace.id);
      assert.ok(store);
      await repo.saveStoreProfile(regBody.workspace.id, {
        ...store,
        domain: SHOP_DOMAIN,
        sourceClassification: 'shopify_oauth',
        sourceMetadata: {
          classification: 'shopify_oauth',
          shopDomain: SHOP_DOMAIN,
        },
      });

      if (connectShop) {
        await repo.saveShopifyConnection({
          id: `sc_${regBody.workspace.id}`,
          workspaceId: regBody.workspace.id,
          shopDomain: SHOP_DOMAIN,
          accessTokenEncrypted: encryptCredential(SECRET_TOKEN),
          grantedScopes: 'read_products',
          keyVersion: 'v1',
          status: 'connected',
          installedAt: new Date().toISOString(),
          lastVerifiedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }

      return { userId: regBody.user.id as string, workspaceId: regBody.workspace.id as string, cookie };
    }

    test('builds Shopify App Embed activation URL strictly from SHOPIFY_API_KEY/{handle}, template=product, and URL encoding while rejecting UUID/UID fallbacks', () => {
      const savedApiKey = process.env.SHOPIFY_API_KEY;
      const savedUuid = process.env.SHOPIFY_THEME_APP_EXTENSION_UUID;
      const savedUid = process.env.SHOPIFY_THEME_APP_EXTENSION_UID;
      const savedHandle = process.env.SHOPIFY_THEME_APP_EXTENSION_HANDLE;

      try {
        // 1. Valid SHOPIFY_API_KEY generates {api_key}/product-schema even if UUID/UID are also present
        process.env.SHOPIFY_API_KEY = '4f9f6772986151b160e59ae5d34ba8dd';
        process.env.SHOPIFY_THEME_APP_EXTENSION_UUID = 'ab12cd34-ef56-7890-1234-abcdef123456';
        process.env.SHOPIFY_THEME_APP_EXTENSION_UID = 'uid99887766';
        delete process.env.SHOPIFY_THEME_APP_EXTENSION_HANDLE;

        assert.equal(
          fs.existsSync(path.resolve(ROOT_DIR, 'extensions/aixshop-structured-data/blocks/product-schema.liquid')),
          true
        );

        const primaryLinks = buildStorefrontExtensionLinks(SHOP_DOMAIN);
        assert.equal(primaryLinks.extensionHandle, 'product-schema');
        assert.equal(primaryLinks.extensionUuidConfigured, true);
        assert.equal(
          primaryLinks.themeEditorAppsUrl,
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product`
        );
        assert.equal(
          primaryLinks.activateAppEmbedUrl,
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product&activateAppId=4f9f6772986151b160e59ae5d34ba8dd%2Fproduct-schema`
        );
        const parsedPrimary = new URL(primaryLinks.activateAppEmbedUrl!);
        assert.equal(parsedPrimary.searchParams.get('context'), 'apps');
        assert.equal(parsedPrimary.searchParams.get('template'), 'product');
        assert.equal(
          parsedPrimary.searchParams.get('activateAppId'),
          '4f9f6772986151b160e59ae5d34ba8dd/product-schema'
        );
        assert.equal(isValidShopifyThemeEditorUrl(primaryLinks.activateAppEmbedUrl, SHOP_DOMAIN), true);

        // 2. Missing / empty SHOPIFY_API_KEY -> no activation link, normal Theme Editor link preserved
        delete process.env.SHOPIFY_API_KEY;
        delete process.env.SHOPIFY_THEME_APP_EXTENSION_UUID;
        delete process.env.SHOPIFY_THEME_APP_EXTENSION_UID;
        const missingLinks = buildStorefrontExtensionLinks(SHOP_DOMAIN);
        assert.equal(missingLinks.extensionUuidConfigured, false);
        assert.equal(missingLinks.activateAppEmbedUrl, null);
        assert.equal(
          missingLinks.themeEditorAppsUrl,
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product`
        );
        assert.equal(isValidShopifyThemeEditorUrl(missingLinks.themeEditorAppsUrl, SHOP_DOMAIN), true);

        // 3. Placeholder SHOPIFY_API_KEY -> no activation link, normal Theme Editor link preserved
        for (const placeholder of ['your_shopify_client_id', 'replace_me', 'placeholder_client_id', '   ']) {
          process.env.SHOPIFY_API_KEY = placeholder;
          const placeholderLinks = buildStorefrontExtensionLinks(SHOP_DOMAIN);
          assert.equal(placeholderLinks.extensionUuidConfigured, false);
          assert.equal(placeholderLinks.activateAppEmbedUrl, null);
          assert.equal(isValidShopifyThemeEditorUrl(placeholderLinks.themeEditorAppsUrl, SHOP_DOMAIN), true);
        }

        // 4. UUID alone cannot generate an activation link
        delete process.env.SHOPIFY_API_KEY;
        process.env.SHOPIFY_THEME_APP_EXTENSION_UUID = 'ab12cd34-ef56-7890-1234-abcdef123456';
        delete process.env.SHOPIFY_THEME_APP_EXTENSION_UID;
        const uuidOnlyLinks = buildStorefrontExtensionLinks(SHOP_DOMAIN);
        assert.equal(uuidOnlyLinks.extensionUuidConfigured, false);
        assert.equal(uuidOnlyLinks.activateAppEmbedUrl, null);
        assert.equal(
          uuidOnlyLinks.themeEditorAppsUrl,
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product`
        );
        assert.equal(isValidShopifyThemeEditorUrl(uuidOnlyLinks.themeEditorAppsUrl, SHOP_DOMAIN), true);

        // 5. UID alone cannot generate an activation link
        delete process.env.SHOPIFY_API_KEY;
        delete process.env.SHOPIFY_THEME_APP_EXTENSION_UUID;
        process.env.SHOPIFY_THEME_APP_EXTENSION_UID = 'ab12cd34-ef56-7890-1234-abcdef123456';
        const uidOnlyLinks = buildStorefrontExtensionLinks(SHOP_DOMAIN);
        assert.equal(uidOnlyLinks.extensionUuidConfigured, false);
        assert.equal(uidOnlyLinks.activateAppEmbedUrl, null);
        assert.equal(
          uidOnlyLinks.themeEditorAppsUrl,
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product`
        );
        assert.equal(isValidShopifyThemeEditorUrl(uidOnlyLinks.themeEditorAppsUrl, SHOP_DOMAIN), true);

        // 6. Invalid shop domain returns null links cleanly
        process.env.SHOPIFY_API_KEY = '4f9f6772986151b160e59ae5d34ba8dd';
        assert.deepEqual(buildStorefrontExtensionLinks('evil.example.com'), {
          themeEditorAppsUrl: null,
          activateAppEmbedUrl: null,
          extensionHandle: 'product-schema',
          extensionUuidConfigured: true,
        });
      } finally {
        if (savedApiKey === undefined) delete process.env.SHOPIFY_API_KEY;
        else process.env.SHOPIFY_API_KEY = savedApiKey;
        if (savedUuid === undefined) delete process.env.SHOPIFY_THEME_APP_EXTENSION_UUID;
        else process.env.SHOPIFY_THEME_APP_EXTENSION_UUID = savedUuid;
        if (savedUid === undefined) delete process.env.SHOPIFY_THEME_APP_EXTENSION_UID;
        else process.env.SHOPIFY_THEME_APP_EXTENSION_UID = savedUid;
        if (savedHandle === undefined) delete process.env.SHOPIFY_THEME_APP_EXTENSION_HANDLE;
        else process.env.SHOPIFY_THEME_APP_EXTENSION_HANDLE = savedHandle;
      }
    });

    test('validates Theme Editor deep links strictly against expected *.myshopify.com shop domain', () => {
      assert.equal(
        isValidShopifyThemeEditorUrl(
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product&activateAppId=4f9f6772986151b160e59ae5d34ba8dd%2Fproduct-schema`,
          SHOP_DOMAIN
        ),
        true
      );
      assert.equal(
        isValidShopifyThemeEditorUrl(
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&activateAppId=uuid-1/product-schema`,
          SHOP_DOMAIN
        ),
        true
      );
      assert.equal(
        isValidShopifyThemeEditorUrl(
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=evil&activateAppId=4f9f6772986151b160e59ae5d34ba8dd%2Fproduct-schema`,
          SHOP_DOMAIN
        ),
        false
      );
      assert.equal(
        isValidShopifyThemeEditorUrl(
          `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&activateAppId=too/many/slashes`,
          SHOP_DOMAIN
        ),
        false
      );
      assert.equal(
        isValidShopifyThemeEditorUrl(
          `http://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps`,
          SHOP_DOMAIN
        ),
        false
      );
      assert.equal(
        isValidShopifyThemeEditorUrl(
          `https://${SHOP_DOMAIN}.evil.com/admin/themes/current/editor?context=apps`,
          SHOP_DOMAIN
        ),
        false
      );
      assert.equal(
        isValidShopifyThemeEditorUrl(
          'https://other-shop.myshopify.com/admin/themes/current/editor?context=apps',
          SHOP_DOMAIN
        ),
        false
      );
    });

    test('enforces auth (401), RBAC (member -> 403), cross-tenant isolation, Consent A/B/C separation, and server-side state persistence', async () => {
      const unauthRes = await fetch(`${baseUrl}/api/shopify/storefront/status`);
      assert.equal(unauthRes.status, 401);

      const wsA = await registerAndConnect('alpha', true);
      const wsBNoShop = await registerAndConnect('beta', false);

      // Member in Workspace A must receive 403 on mutations
      const memberUser = await repo.createUser({
        id: `usr_mem_${crypto.randomBytes(3).toString('hex')}`,
        email: `member-${crypto.randomBytes(3).toString('hex')}@example.test`,
        passwordHash: 'hash',
        fullName: 'Workspace Member',
      });
      const memId = `mem_${wsA.workspaceId}_${memberUser.id}`;
      (repo as any).memberships.set(memId, {
        id: memId,
        workspaceId: wsA.workspaceId,
        userId: memberUser.id,
        role: 'member',
        createdAt: new Date().toISOString(),
      });
      const memToken = `tok_${crypto.randomBytes(16).toString('hex')}`;
      await repo.createSession({
        id: `sess_m_${crypto.randomBytes(4).toString('hex')}`,
        sessionTokenHash: hashSessionToken(memToken),
        userId: memberUser.id,
        activeWorkspaceId: wsA.workspaceId,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });

      const memberConsentAttempt = await fetch(`${baseUrl}/api/shopify/storefront/consent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${memToken}`,
        },
        body: JSON.stringify({ granted: true }),
      });
      assert.equal(memberConsentAttempt.status, 403);

      // Workspace B (disconnected) cannot approve Consent B or see Workspace A state
      const wsBStatusRes = await fetch(`${baseUrl}/api/shopify/storefront/status`, {
        headers: { Cookie: `aixshop_session=${wsBNoShop.cookie}` },
      });
      assert.equal(wsBStatusRes.status, 200);
      const wsBStatus = await wsBStatusRes.json();
      assert.equal(wsBStatus.shopConnected, false);
      assert.equal(wsBStatus.consentA.granted, false);
      assert.equal(wsBStatus.consentB.granted, false);

      const wsBConsentFail = await fetch(`${baseUrl}/api/shopify/storefront/consent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsBNoShop.cookie}`,
        },
        body: JSON.stringify({ granted: true }),
      });
      assert.equal(wsBConsentFail.status, 400);

      // Consent C cannot be activated in Phase 1
      const consentCFail = await fetch(`${baseUrl}/api/shopify/storefront/consent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({ granted: true, consentC: true }),
      });
      assert.equal(consentCFail.status, 400);

      // Activation verification before Consent B is blocked (403)
      const verifyBeforeConsent = await fetch(`${baseUrl}/api/shopify/storefront/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({ mode: 'activation' }),
      });
      assert.equal(verifyBeforeConsent.status, 403);

      // Run Preflight -> NO_EXISTING_SCHEMA
      mockStorefrontHtmlByUrl[`https://${SHOP_DOMAIN}/products/merino-coat`] = {
        status: 200,
        body: '<html><head><title>Merino Coat</title></head><body><h1>Merino Coat</h1></body></html>',
      };
      const preflightRes = await fetch(`${baseUrl}/api/shopify/storefront/preflight`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(preflightRes.status, 200);
      const preflightBody = await preflightRes.json();
      assert.equal(preflightBody.preflight.classification, 'NO_EXISTING_SCHEMA');
      assert.doesNotMatch(JSON.stringify(preflightBody), new RegExp(SECRET_TOKEN));

      // Approve Consent B (server ignores client-supplied grantedAt / preflightClassificationAtConsent forgery)
      const consentRes = await fetch(`${baseUrl}/api/shopify/storefront/consent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({
          granted: true,
          grantedByUserId: 'forged_attacker',
          preflightClassificationAtConsent: 'VALID_EXISTING_SCHEMA',
        }),
      });
      assert.equal(consentRes.status, 200);
      const consentBody = await consentRes.json();
      assert.equal(consentBody.status.consentB.granted, true);
      assert.equal(consentBody.status.consentB.grantedByUserId, wsA.userId);
      assert.equal(consentBody.status.consentB.preflightClassificationAtConsent, 'NO_EXISTING_SCHEMA');
      assert.equal(consentBody.status.consentC.granted, false);
      assert.equal(consentBody.status.consentC.activeInPhase1, false);
      assert.equal(
        consentBody.status.extensionLinks.activateAppEmbedUrl,
        `https://${SHOP_DOMAIN}/admin/themes/current/editor?context=apps&template=product&activateAppId=4f9f6772986151b160e59ae5d34ba8dd%2Fproduct-schema`
      );

      // Verify existing store sourceMetadata keys remained intact alongside storefrontStructuredData
      const persistedStore = await repo.getStoreByWorkspace(wsA.workspaceId);
      assert.equal(persistedStore?.sourceMetadata?.classification, 'shopify_oauth');
      assert.equal((persistedStore?.sourceMetadata as any)?.storefrontStructuredData?.consentB?.granted, true);

      // Simulate merchant enabling App Embed & live HTML matching Shopify Admin data
      mockStorefrontHtmlByUrl[`https://${SHOP_DOMAIN}/products/merino-coat`] = {
        status: 200,
        body: `<html><head><script type="application/ld+json" id="aixshop-product-schema">${JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: 'Merino Coat',
          url: `https://${SHOP_DOMAIN}/products/merino-coat?variant=501`,
          sku: 'MC-01',
          gtin13: '0123456789012',
          offers: {
            '@type': 'Offer',
            url: `https://${SHOP_DOMAIN}/products/merino-coat?variant=501`,
            price: '120.00',
            priceCurrency: 'USD',
            availability: 'https://schema.org/InStock',
          },
        })}</script></head></html>`,
      };

      const verifyRes = await fetch(`${baseUrl}/api/shopify/storefront/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({ mode: 'activation' }),
      });
      assert.equal(verifyRes.status, 200);
      const verifyBody = await verifyRes.json();
      assert.equal(verifyBody.verification.outcome, 'live_storefront_verified');
      assert.doesNotMatch(JSON.stringify(verifyBody), new RegExp(SECRET_TOKEN));

      // Simulate Shopify storefront password gate -> returns unverified cleanly
      mockStorefrontHtmlByUrl[`https://${SHOP_DOMAIN}/products/merino-coat`] = {
        status: 302,
        body: '',
        headers: { location: `https://${SHOP_DOMAIN}/password` },
      };
      const pwdVerifyRes = await fetch(`${baseUrl}/api/shopify/storefront/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({ mode: 'activation' }),
      });
      assert.equal(pwdVerifyRes.status, 200);
      const pwdVerifyBody = await pwdVerifyRes.json();
      assert.equal(pwdVerifyBody.verification.outcome, 'unverified');

      // Revoke Consent B + merchant disables App Embed -> removal verification returns deactivated_confirmed
      const revokeRes = await fetch(`${baseUrl}/api/shopify/storefront/consent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({ granted: false }),
      });
      assert.equal(revokeRes.status, 200);
      const revokeBody = await revokeRes.json();
      assert.equal(revokeBody.status.consentB.granted, false);
      assert.ok(revokeBody.status.consentB.revokedAt);

      mockStorefrontHtmlByUrl[`https://${SHOP_DOMAIN}/products/merino-coat`] = {
        status: 200,
        body: '<html><head></head><body>App embed removed</body></html>',
      };
      const removalRes = await fetch(`${baseUrl}/api/shopify/storefront/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: `aixshop_session=${wsA.cookie}`,
        },
        body: JSON.stringify({ mode: 'removal' }),
      });
      assert.equal(removalRes.status, 200);
      const removalBody = await removalRes.json();
      assert.equal(removalBody.verification.outcome, 'deactivated_confirmed');
    });
  });
});
