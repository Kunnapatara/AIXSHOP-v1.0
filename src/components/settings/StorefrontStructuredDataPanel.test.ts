import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { StorefrontStructuredDataPanel } from './StorefrontStructuredDataPanel';
import { apiClient, ShopifyStatusResponse } from '../../api/client';
import {
  DEFAULT_OUTCOME_BOUNDARY_NOTICE,
  STOREFRONT_DEACTIVATION_NOTICE,
  STOREFRONT_DISCLOSED_PUBLIC_FIELDS,
  STOREFRONT_LIMITATIONS_NOTICE,
  STOREFRONT_STRUCTURED_DATA_POLICY_VERSION,
  StorefrontStatusResponse,
} from '../../domain/storefront/schemaTypes';

function createUiTestDom() {
  const doc: any = {
    nodeType: 9,
    nodeName: '#document',
    title: 'AIXSHOP Storefront Panel Test',
    ownerDocument: null,
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
  doc.ownerDocument = doc;

  function linkSiblings(nodes: any[]) {
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].previousSibling = i > 0 ? nodes[i - 1] : null;
      nodes[i].nextSibling = i < nodes.length - 1 ? nodes[i + 1] : null;
    }
  }

  function makeElement(tagName: string): any {
    const childNodes: any[] = [];
    const attrs: Record<string, string> = {};
    let _text = '';
    const el: any = {
      nodeType: 1,
      nodeName: tagName.toUpperCase(),
      tagName: tagName.toUpperCase(),
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      ownerDocument: doc,
      parentNode: null,
      childNodes,
      get children() {
        return childNodes.filter(c => c.nodeType === 1);
      },
      nextSibling: null,
      previousSibling: null,
      style: {},
      attributes: attrs,
      value: '',
      checked: false,
      disabled: false,
      get firstChild() {
        return childNodes[0] ?? null;
      },
      get lastChild() {
        return childNodes[childNodes.length - 1] ?? null;
      },
      get textContent() {
        if (childNodes.length === 0) return _text;
        return childNodes.map(c => c.textContent).join('');
      },
      set textContent(val: string) {
        childNodes.length = 0;
        _text = String(val ?? '');
      },
      appendChild(child: any) {
        return el.insertBefore(child, null);
      },
      insertBefore(child: any, refChild: any) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = el;
        if (!refChild) childNodes.push(child);
        else {
          const idx = childNodes.indexOf(refChild);
          if (idx === -1) childNodes.push(child);
          else childNodes.splice(idx, 0, child);
        }
        linkSiblings(childNodes);
        return child;
      },
      removeChild(child: any) {
        const idx = childNodes.indexOf(child);
        if (idx !== -1) {
          childNodes.splice(idx, 1);
          child.parentNode = null;
          linkSiblings(childNodes);
        }
        return child;
      },
      setAttribute(k: string, v: string) {
        attrs[k] = String(v);
        if (k === 'disabled') el.disabled = true;
        if (k === 'checked') el.checked = true;
      },
      getAttribute(k: string) {
        return k in attrs ? attrs[k] : null;
      },
      removeAttribute(k: string) {
        delete attrs[k];
        if (k === 'disabled') el.disabled = false;
        if (k === 'checked') el.checked = false;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    return el;
  }

  function makeTextOrComment(nodeType: number, text: string): any {
    return {
      nodeType,
      nodeName: nodeType === 3 ? '#text' : '#comment',
      ownerDocument: doc,
      parentNode: null,
      childNodes: [],
      children: [],
      nextSibling: null,
      previousSibling: null,
      nodeValue: String(text ?? ''),
      get textContent() {
        return nodeType === 3 ? this.nodeValue ?? '' : '';
      },
      set textContent(val: string) {
        this.nodeValue = String(val ?? '');
      },
      appendChild: (c: any) => c,
      insertBefore: (c: any) => c,
      removeChild: (c: any) => c,
      setAttribute: () => {},
      getAttribute: () => null,
      removeAttribute: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
  }

  doc.createElement = (tag: string) => makeElement(tag);
  doc.createElementNS = (_ns: string, tag: string) => makeElement(tag);
  doc.createTextNode = (t: string) => makeTextOrComment(3, t);
  doc.createComment = (t: string) => makeTextOrComment(8, t);
  doc.documentElement = makeElement('html');
  doc.head = makeElement('head');
  doc.body = makeElement('body');

  const win: any = {
    document: doc,
    location: { href: 'http://localhost:3000/', origin: 'http://localhost:3000', pathname: '/', search: '' },
    HTMLIFrameElement: function HTMLIFrameElement() {},
    HTMLElement: function HTMLElement() {},
    Element: function Element() {},
    Node: function Node() {},
  };
  doc.defaultView = win;

  return { doc, win, container: makeElement('div') };
}

function getReactProps(node: any): Record<string, any> {
  const key = Object.keys(node || {}).find(k => k.startsWith('__reactProps$'));
  return key ? node[key] : {};
}

function findElements(root: any, predicate: (node: any) => boolean): any[] {
  const out: any[] = [];
  function walk(node: any) {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1 && predicate(node)) out.push(node);
    if (Array.isArray(node.childNodes)) {
      for (const c of node.childNodes) walk(c);
    }
  }
  walk(root);
  return out;
}

function findButtonByText(root: any, textFragment: string): any | undefined {
  return findElements(
    root,
    n => n.tagName === 'BUTTON' && String(n.textContent || '').includes(textFragment)
  )[0];
}

function buildStatusFixture(overrides: Partial<StorefrontStatusResponse> = {}): StorefrontStatusResponse {
  return {
    shopConnected: true,
    shopDomain: 'nordic-demo.myshopify.com',
    primaryDomainHost: 'nordic-demo.myshopify.com',
    consentA: {
      granted: true,
      connected: true,
      shopDomain: 'nordic-demo.myshopify.com',
      scopes: ['read_products'],
      reauthorizationRequired: false,
    },
    consentB: {
      granted: false,
      grantedAt: null,
      grantedByUserId: null,
      policyVersion: STOREFRONT_STRUCTURED_DATA_POLICY_VERSION,
      preflightClassificationAtConsent: null,
      revokedAt: null,
      revokedByUserId: null,
      disclosedFields: STOREFRONT_DISCLOSED_PUBLIC_FIELDS,
    },
    consentC: {
      granted: false,
      activeInPhase1: false,
      note: 'Locked inactive in Phase 1',
    },
    lastPreflight: null,
    lastVerification: null,
    extensionLinks: {
      themeEditorAppsUrl: 'https://nordic-demo.myshopify.com/admin/themes/current/editor?context=apps&template=product',
      activateAppEmbedUrl:
        'https://nordic-demo.myshopify.com/admin/themes/current/editor?context=apps&template=product&activateAppId=4f9f6772986151b160e59ae5d34ba8dd%2Fproduct-schema',
      extensionHandle: 'product-schema',
      extensionUuidConfigured: true,
    },
    limitationsNotice: STOREFRONT_LIMITATIONS_NOTICE,
    deactivationNotice: STOREFRONT_DEACTIVATION_NOTICE,
    reauthorizationNotice: null,
    ...overrides,
  };
}

describe('StorefrontStructuredDataPanel UI Behavior & Safety Controls', () => {
  let prevWin: any;
  let prevDoc: any;
  let prevAct: any;
  let origGetStatus: typeof apiClient.getShopifyStorefrontStatus;
  let origPreflight: typeof apiClient.runShopifyStorefrontPreflight;
  let origConsent: typeof apiClient.updateShopifyStorefrontConsent;
  let origVerify: typeof apiClient.verifyShopifyStorefrontSchema;

  beforeEach(() => {
    prevWin = (globalThis as any).window;
    prevDoc = (globalThis as any).document;
    prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    origGetStatus = apiClient.getShopifyStorefrontStatus;
    origPreflight = apiClient.runShopifyStorefrontPreflight;
    origConsent = apiClient.updateShopifyStorefrontConsent;
    origVerify = apiClient.verifyShopifyStorefrontSchema;
  });

  afterEach(() => {
    apiClient.getShopifyStorefrontStatus = origGetStatus;
    apiClient.runShopifyStorefrontPreflight = origPreflight;
    apiClient.updateShopifyStorefrontConsent = origConsent;
    apiClient.verifyShopifyStorefrontSchema = origVerify;

    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
  });

  test('renders Consent A/B/C separation, requires explicit opt-in checkbox before Consent B, displays preflight, Theme Editor deep link, live verification, and removal', async () => {
    const dom = createUiTestDom();
    (globalThis as any).window = dom.win;
    (globalThis as any).document = dom.doc;

    const baseStatus = buildStatusFixture();
    apiClient.getShopifyStorefrontStatus = async () => baseStatus;

    apiClient.runShopifyStorefrontPreflight = async () => {
      const preflight = {
        executedAt: '2026-12-12T04:00:00.000Z',
        classification: 'VALID_EXISTING_SCHEMA' as const,
        summary: 'Valid existing Product JSON-LD already exists.',
        recommendation: 'We recommend keeping the AIXSHOP App Embed disabled to avoid duplicates.',
        inspectedUrls: [
          {
            url: 'https://nordic-demo.myshopify.com/products/wool-coat',
            productHandle: 'wool-coat',
            productTitle: 'Wool Coat',
            fetchStatus: 'ok' as const,
            totalJsonLdScripts: 1,
            parseErrors: 0,
            aixshopBlockCount: 0,
            thirdPartyProductBlockCount: 1,
            existingClassification: 'VALID_EXISTING_SCHEMA' as const,
            blocks: [],
            diffs: [],
            issues: [],
            warnings: [],
            marketsCurrencyDifferenceDetected: false,
          },
        ],
        representativeCount: 1,
        duplicateBlocksDetected: false,
        conflictingSchemasDetected: false,
        limitationsNote: STOREFRONT_LIMITATIONS_NOTICE,
      };
      return {
        success: true,
        preflight,
        status: buildStatusFixture({ lastPreflight: preflight }),
      };
    };

    const consentCalls: Array<boolean> = [];
    apiClient.updateShopifyStorefrontConsent = async ({ granted }) => {
      consentCalls.push(granted);
      return {
        success: true,
        status: buildStatusFixture({
          consentB: {
            ...baseStatus.consentB,
            granted,
            grantedAt: granted ? '2026-12-12T04:01:00.000Z' : null,
            revokedAt: granted ? null : '2026-12-12T04:02:00.000Z',
          },
        }),
      };
    };

    apiClient.verifyShopifyStorefrontSchema = async ({ mode } = {}) => {
      const verification =
        mode === 'removal'
          ? {
              executedAt: '2026-12-12T04:03:00.000Z',
              mode: 'removal' as const,
              outcome: 'deactivated_confirmed' as const,
              summary: 'Removal confirmed: #aixshop-product-schema absent.',
              targetUrl: 'https://nordic-demo.myshopify.com/products/wool-coat',
              productHandle: 'wool-coat',
              aixshopScriptFound: false,
              aixshopBlockCount: 0,
              thirdPartySchemaPresent: false,
              jsonLdValid: false,
              matchesShopifyAdminData: false,
              marketsCurrencyDifferenceDetected: false,
              diffs: [],
              issues: [],
              warnings: [],
              outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
            }
          : {
              executedAt: '2026-12-12T04:01:30.000Z',
              mode: 'activation' as const,
              outcome: 'live_storefront_verified' as const,
              summary: 'Live storefront verified against fresh Shopify Admin data.',
              targetUrl: 'https://nordic-demo.myshopify.com/products/wool-coat',
              productHandle: 'wool-coat',
              aixshopScriptFound: true,
              aixshopBlockCount: 1,
              thirdPartySchemaPresent: false,
              jsonLdValid: true,
              matchesShopifyAdminData: true,
              marketsCurrencyDifferenceDetected: true,
              diffs: [
                {
                  field: 'name',
                  status: 'match' as const,
                  message: 'Product name matches Shopify Admin.',
                },
              ],
              issues: [],
              warnings: ['Storefront currency EUR differs from Shopify default USD.'],
              outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
            };

      return {
        success: true,
        verification,
        status: buildStatusFixture({
          consentB: {
            ...baseStatus.consentB,
            granted: mode !== 'removal',
          },
          lastVerification: verification,
        }),
      };
    };

    const shopifyStatusProp: ShopifyStatusResponse = {
      connected: true,
      status: 'connected',
      shopDomain: 'nordic-demo.myshopify.com',
      grantedScopes: ['read_products'],
      installedAt: '2026-12-01T00:00:00.000Z',
      lastVerifiedAt: '2026-12-01T00:00:00.000Z',
    };

    const root: Root = createRoot(dom.container);
    await act(async () => {
      root.render(
        React.createElement(StorefrontStructuredDataPanel, {
          isAuthenticated: true,
          workspaceRole: 'owner',
          shopifyStatus: shopifyStatusProp,
        })
      );
    });

    const initialText = dom.container.textContent;
    assert.match(initialText, /Consent A: Shopify OAuth/);
    assert.match(initialText, /Consent B: Storefront Schema/);
    assert.match(initialText, /Consent C: Product Feeds/);
    assert.match(initialText, /Inactive \(Phase 1\)/);
    assert.match(initialText, /cannot automatically suppress or overwrite/i);

    const approveBtn = findButtonByText(dom.container, 'Approve Consent B');
    assert.ok(approveBtn);
    assert.equal(
      Boolean(approveBtn.disabled || getReactProps(approveBtn).disabled),
      true,
      'Approve Consent B button must remain disabled until merchant checks explicit consent box'
    );

    // 1. Run Schema Preflight
    const preflightBtn = findButtonByText(dom.container, 'Run Schema Preflight');
    assert.ok(preflightBtn);
    await act(async () => {
      getReactProps(preflightBtn).onClick?.();
    });
    assert.match(dom.container.textContent, /VALID_EXISTING_SCHEMA/);
    assert.match(dom.container.textContent, /keeping the AIXSHOP App Embed disabled/i);

    // 2. Check Consent B box and Approve
    const checkbox = findElements(
      dom.container,
      n => n.tagName === 'INPUT' && getReactProps(n).type === 'checkbox'
    )[0];
    assert.ok(checkbox);
    await act(async () => {
      checkbox.checked = true;
      getReactProps(checkbox).onChange?.({ target: { checked: true } });
    });
    await act(async () => {
      getReactProps(findButtonByText(dom.container, 'Approve Consent B')).onClick?.();
    });
    assert.deepEqual(consentCalls, [true]);

    // Deep link anchor must exist and match verified Theme Editor URL
    const anchors = findElements(dom.container, n => n.tagName === 'A');
    const editorAnchor = anchors.find(a =>
      String(a.getAttribute('href') || '').includes('/admin/themes/current/editor')
    );
    assert.ok(editorAnchor, 'Verified Theme Editor App Embed deep link should render after Consent B');
    assert.equal(
      editorAnchor.getAttribute('href'),
      'https://nordic-demo.myshopify.com/admin/themes/current/editor?context=apps&template=product&activateAppId=4f9f6772986151b160e59ae5d34ba8dd%2Fproduct-schema'
    );

    // 3. Verify Live Storefront Schema
    const verifyBtn = findButtonByText(dom.container, 'Verify Live Storefront Schema');
    assert.ok(verifyBtn);
    await act(async () => {
      getReactProps(verifyBtn).onClick?.();
    });
    const verifiedText = dom.container.textContent;
    assert.match(verifiedText, /Live Storefront Verified/);
    assert.match(verifiedText, /Shopify Markets Currency Notice/);
    assert.match(verifiedText, /Google Rich Results:\s*NOT guaranteed/i);

    // 4. Revoke & Verify Removal
    const revokeBtn = findButtonByText(dom.container, 'Revoke Consent B');
    assert.ok(revokeBtn);
    await act(async () => {
      getReactProps(revokeBtn).onClick?.();
    });
    const verifyRemovalBtn = findButtonByText(dom.container, 'Verify Removal');
    assert.ok(verifyRemovalBtn);
    await act(async () => {
      getReactProps(verifyRemovalBtn).onClick?.();
    });
    assert.match(dom.container.textContent, /Deactivated & Removal Confirmed/);
    assert.match(dom.container.textContent, /does NOT automatically turn off a Shopify Theme App Embed/i);

    await act(async () => {
      root.unmount();
    });
  });

  test('never renders tampered/malicious Theme Editor deep links', async () => {
    const dom = createUiTestDom();
    (globalThis as any).window = dom.win;
    (globalThis as any).document = dom.doc;

    apiClient.getShopifyStorefrontStatus = async () =>
      buildStatusFixture({
        consentB: {
          ...buildStatusFixture().consentB,
          granted: true,
        },
        extensionLinks: {
          themeEditorAppsUrl: 'https://evil.example.com/admin/themes/current/editor?context=apps',
          activateAppEmbedUrl: 'https://nordic-demo.myshopify.com.evil.com/admin/themes/current/editor?context=apps&activateAppId=x/y',
          extensionHandle: 'product-schema',
          extensionUuidConfigured: true,
        },
      });

    const root: Root = createRoot(dom.container);
    await act(async () => {
      root.render(
        React.createElement(StorefrontStructuredDataPanel, {
          isAuthenticated: true,
          workspaceRole: 'owner',
          shopifyStatus: {
            connected: true,
            status: 'connected',
            shopDomain: 'nordic-demo.myshopify.com',
            grantedScopes: ['read_products'],
            installedAt: null,
            lastVerifiedAt: null,
          },
        })
      );
    });

    const anchors = findElements(dom.container, n => n.tagName === 'A');
    assert.equal(anchors.length, 0, 'Malicious or mismatched Theme Editor links must never be rendered');
    assert.match(dom.container.textContent, /Theme Editor Link Unavailable/);

    await act(async () => {
      root.unmount();
    });
  });
});
