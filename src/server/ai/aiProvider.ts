import { GoogleGenAI, Type } from '@google/genai';
import { AiProviderRuntimeStatus } from '../../domain/intelligence/types';

export interface AiStoreAnalysisInput {
  storeName: string;
  domain?: string;
  brandDescription?: string;
  storefrontSnippet?: string;
  sampleCategories: string[];
  sampleProductTitles: string[];
}

export interface AiStoreAnalysisOutput {
  businessType?: string;
  primaryProductGroups?: string[];
  targetCustomers?: string[];
  marketsAndCountries?: string[];
  languages?: string[];
  salesChannels?: string[];
  differentiators?: string[];
  brandKeywords?: string[];
  positioningSummary?: string;
  confidence: number;
}

export interface AiProductAnalysisInput {
  productId: string;
  title: string;
  brand: string;
  category: string;
  description: string;
  existingAttributes: Record<string, string>;
  variantTitles: string[];
}

export interface AiProductAnalysisOutput {
  productType?: string;
  primaryFunction?: string;
  keyFeatures?: string[];
  targetUseCases?: string[];
  extractedAttributes: Record<string, string>;
  confidence: number;
}

export interface AiProviderAnalysisResult<T> {
  status: AiProviderRuntimeStatus;
  usedAi: boolean;
  isSimulated: boolean;
  providerName: string;
  model?: string;
  data?: T;
  reason?: string;
  analyzedAt: string;
}

export interface CommerceAiProvider {
  readonly providerName: string;
  getStatus(): AiProviderRuntimeStatus;
  analyzeStoreContext(input: AiStoreAnalysisInput): Promise<AiProviderAnalysisResult<AiStoreAnalysisOutput>>;
  analyzeProductSemantics(input: AiProductAnalysisInput): Promise<AiProviderAnalysisResult<AiProductAnalysisOutput>>;
}

const DEFAULT_AI_TIMEOUT_MS = 12_000;
const PLACEHOLDER_KEYS = new Set([
  '',
  'MY_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'GEMINI_API_KEY',
  'REPLACE_ME',
  'changeme',
]);

export function resolveConfiguredGeminiApiKey(): string | null {
  const raw = (process.env.GEMINI_API_KEY || '').trim();
  if (!raw || PLACEHOLDER_KEYS.has(raw) || raw.length < 16) {
    return null;
  }
  return raw;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export class NotConfiguredAiProvider implements CommerceAiProvider {
  public readonly providerName = 'none';
  private readonly reason: string;

  constructor(reason = 'External AI provider is not configured (GEMINI_API_KEY missing or placeholder). Using deterministic local extraction only.') {
    this.reason = reason;
  }

  getStatus(): AiProviderRuntimeStatus {
    return 'not_configured';
  }

  async analyzeStoreContext(): Promise<AiProviderAnalysisResult<AiStoreAnalysisOutput>> {
    return {
      status: 'not_configured',
      usedAi: false,
      isSimulated: false,
      providerName: this.providerName,
      reason: this.reason,
      analyzedAt: new Date().toISOString(),
    };
  }

  async analyzeProductSemantics(): Promise<AiProviderAnalysisResult<AiProductAnalysisOutput>> {
    return {
      status: 'not_configured',
      usedAi: false,
      isSimulated: false,
      providerName: this.providerName,
      reason: this.reason,
      analyzedAt: new Date().toISOString(),
    };
  }
}

export class GeminiCommerceAiProvider implements CommerceAiProvider {
  public readonly providerName = 'google_gemini';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private client: GoogleGenAI | null = null;

  constructor(options?: { apiKey?: string; model?: string; timeoutMs?: number }) {
    this.apiKey = (options?.apiKey || resolveConfiguredGeminiApiKey() || '').trim();
    this.model = options?.model || 'gemini-4-hydrogen';
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  }

  getStatus(): AiProviderRuntimeStatus {
    return this.apiKey ? 'configured' : 'not_configured';
  }

  private getClient(): GoogleGenAI | null {
    if (!this.apiKey) return null;
    if (!this.client) {
      this.client = new GoogleGenAI({
        apiKey: this.apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
    return this.client;
  }

  async analyzeStoreContext(input: AiStoreAnalysisInput): Promise<AiProviderAnalysisResult<AiStoreAnalysisOutput>> {
    const nowIso = new Date().toISOString();
    const ai = this.getClient();
    if (!ai) {
      return {
        status: 'not_configured',
        usedAi: false,
        isSimulated: false,
        providerName: this.providerName,
        reason: 'GEMINI_API_KEY is not configured.',
        analyzedAt: nowIso,
      };
    }

    try {
      const prompt = [
        'Analyze this e-commerce store profile strictly from the provided factual inputs. Do not invent facts.',
        `Store Name: ${input.storeName}`,
        `Domain: ${input.domain || 'unspecified'}`,
        `Brand Description: ${input.brandDescription || 'unspecified'}`,
        `Storefront Snippet: ${(input.storefrontSnippet || '').slice(0, 1800)}`,
        `Catalog Categories: ${input.sampleCategories.slice(0, 20).join(', ')}`,
        `Sample Products: ${input.sampleProductTitles.slice(0, 20).join(' | ')}`,
      ].join('\n');

      const response = await withTimeout(
        ai.models.generateContent({
          model: this.model,
          contents: prompt,
          config: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                businessType: { type: Type.STRING },
                primaryProductGroups: { type: Type.ARRAY, items: { type: Type.STRING } },
                targetCustomers: { type: Type.ARRAY, items: { type: Type.STRING } },
                marketsAndCountries: { type: Type.ARRAY, items: { type: Type.STRING } },
                languages: { type: Type.ARRAY, items: { type: Type.STRING } },
                salesChannels: { type: Type.ARRAY, items: { type: Type.STRING } },
                differentiators: { type: Type.ARRAY, items: { type: Type.STRING } },
                brandKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                positioningSummary: { type: Type.STRING },
                confidence: { type: Type.NUMBER },
              },
            },
          },
        }),
        this.timeoutMs,
        'Gemini store context analysis'
      );

      const rawText = response.text || '';
      const parsed = JSON.parse(rawText) as AiStoreAnalysisOutput;
      return {
        status: 'configured',
        usedAi: true,
        isSimulated: false,
        providerName: this.providerName,
        model: this.model,
        data: {
          ...parsed,
          confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.72,
        },
        analyzedAt: nowIso,
      };
    } catch (err: any) {
      return {
        status: 'unavailable',
        usedAi: false,
        isSimulated: false,
        providerName: this.providerName,
        model: this.model,
        reason: `AI provider invocation failed safely; fell back to deterministic analysis (${err?.message || 'error'}).`,
        analyzedAt: nowIso,
      };
    }
  }

  async analyzeProductSemantics(input: AiProductAnalysisInput): Promise<AiProviderAnalysisResult<AiProductAnalysisOutput>> {
    const nowIso = new Date().toISOString();
    const ai = this.getClient();
    if (!ai) {
      return {
        status: 'not_configured',
        usedAi: false,
        isSimulated: false,
        providerName: this.providerName,
        reason: 'GEMINI_API_KEY is not configured.',
        analyzedAt: nowIso,
      };
    }

    try {
      const prompt = [
        'Extract factual structured e-commerce attributes and semantic function from this product record. Never invent barcodes, prices, or certifications.',
        `Title: ${input.title}`,
        `Brand: ${input.brand}`,
        `Category: ${input.category}`,
        `Description: ${input.description.slice(0, 2000)}`,
        `Existing Attributes: ${JSON.stringify(input.existingAttributes)}`,
        `Variants: ${input.variantTitles.slice(0, 15).join(', ')}`,
      ].join('\n');

      const response = await withTimeout(
        ai.models.generateContent({
          model: this.model,
          contents: prompt,
          config: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                productType: { type: Type.STRING },
                primaryFunction: { type: Type.STRING },
                keyFeatures: { type: Type.ARRAY, items: { type: Type.STRING } },
                targetUseCases: { type: Type.ARRAY, items: { type: Type.STRING } },
                extractedAttributesJson: { type: Type.STRING },
                confidence: { type: Type.NUMBER },
              },
            },
          },
        }),
        this.timeoutMs,
        'Gemini product semantic analysis'
      );

      const rawText = response.text || '';
      const rawParsed = JSON.parse(rawText) as {
        productType?: string;
        primaryFunction?: string;
        keyFeatures?: string[];
        targetUseCases?: string[];
        extractedAttributesJson?: string;
        confidence?: number;
      };
      let extractedAttributes: Record<string, string> = {};
      if (rawParsed.extractedAttributesJson) {
        try {
          const attrObj = JSON.parse(rawParsed.extractedAttributesJson);
          if (attrObj && typeof attrObj === 'object') {
            for (const [k, v] of Object.entries(attrObj)) {
              if (typeof v === 'string' && v.trim()) {
                extractedAttributes[k] = v.trim();
              }
            }
          }
        } catch {
          extractedAttributes = {};
        }
      }

      return {
        status: 'configured',
        usedAi: true,
        isSimulated: false,
        providerName: this.providerName,
        model: this.model,
        data: {
          productType: rawParsed.productType,
          primaryFunction: rawParsed.primaryFunction,
          keyFeatures: Array.isArray(rawParsed.keyFeatures) ? rawParsed.keyFeatures : [],
          targetUseCases: Array.isArray(rawParsed.targetUseCases) ? rawParsed.targetUseCases : [],
          extractedAttributes,
          confidence: typeof rawParsed.confidence === 'number' ? Math.max(0, Math.min(1, rawParsed.confidence)) : 0.72,
        },
        analyzedAt: nowIso,
      };
    } catch (err: any) {
      return {
        status: 'unavailable',
        usedAi: false,
        isSimulated: false,
        providerName: this.providerName,
        model: this.model,
        reason: `AI provider invocation failed safely; fell back to deterministic extraction (${err?.message || 'error'}).`,
        analyzedAt: nowIso,
      };
    }
  }
}

export class MockCommerceAiProvider implements CommerceAiProvider {
  public readonly providerName = 'mock_ai_provider';

  getStatus(): AiProviderRuntimeStatus {
    return 'mock_test';
  }

  async analyzeStoreContext(input: AiStoreAnalysisInput): Promise<AiProviderAnalysisResult<AiStoreAnalysisOutput>> {
    const categories = input.sampleCategories.length > 0 ? input.sampleCategories : ['General Retail'];
    return {
      status: 'mock_test',
      usedAi: true,
      isSimulated: true,
      providerName: this.providerName,
      model: 'mock-commerce-intelligence-v1',
      data: {
        businessType: categories.some((c) => /coffee|tea|food|beverage/i.test(c))
          ? 'Specialty Consumables & DTC Brand'
          : 'Direct-to-Consumer Online Retailer',
        primaryProductGroups: categories.slice(0, 5),
        targetCustomers: ['Online shoppers comparing structured specifications'],
        marketsAndCountries: ['Global / Online'],
        languages: ['English'],
        salesChannels: ['Direct Storefront', 'AI Discovery Assistants'],
        differentiators: input.brandDescription
          ? [input.brandDescription.slice(0, 120)]
          : ['Catalog structured specification readiness'],
        brandKeywords: [input.storeName, ...categories].filter(Boolean).slice(0, 8),
        positioningSummary: `[Mock AI Inference] ${input.storeName} focuses on ${categories.slice(0, 3).join(', ')}.`,
        confidence: 0.78,
      },
      analyzedAt: new Date().toISOString(),
    };
  }

  async analyzeProductSemantics(input: AiProductAnalysisInput): Promise<AiProviderAnalysisResult<AiProductAnalysisOutput>> {
    const extractedAttributes: Record<string, string> = {};
    const text = `${input.title} ${input.description}`.toLowerCase();
    if (text.includes('cotton')) extractedAttributes.material = 'Cotton';
    else if (text.includes('ceramic')) extractedAttributes.material = 'Ceramic';
    else if (text.includes('steel')) extractedAttributes.material = 'Stainless Steel';
    if (text.includes('black')) extractedAttributes.color = 'Black';
    else if (text.includes('white')) extractedAttributes.color = 'White';

    return {
      status: 'mock_test',
      usedAi: true,
      isSimulated: true,
      providerName: this.providerName,
      model: 'mock-commerce-intelligence-v1',
      data: {
        productType: input.category || 'Retail Product',
        primaryFunction: `[Mock AI Inference] Designed for ${input.category.toLowerCase() || 'everyday commerce'} use based on "${input.title}".`,
        keyFeatures: input.description
          ? input.description.split(/[.!?]/).map((s) => s.trim()).filter((s) => s.length > 10).slice(0, 3)
          : [],
        targetUseCases: [input.category || 'General retail'],
        extractedAttributes,
        confidence: 0.76,
      },
      analyzedAt: new Date().toISOString(),
    };
  }
}

export function createServerCommerceAiProvider(options?: {
  allowLiveAi?: boolean;
  mockProvider?: CommerceAiProvider;
}): CommerceAiProvider {
  if (options?.mockProvider) {
    return options.mockProvider;
  }
  const configuredKey = resolveConfiguredGeminiApiKey();
  if (!configuredKey) {
    return new NotConfiguredAiProvider();
  }
  if (options?.allowLiveAi === false || process.env.NODE_ENV === 'test') {
    return new NotConfiguredAiProvider(
      'External Gemini AI provider skipped automatically in test/offline mode unless explicitly opted in.'
    );
  }
  return new GeminiCommerceAiProvider({ apiKey: configuredKey });
}
