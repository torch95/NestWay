import type { ApiConfig, LlmProvider } from './config';
import type { ByokPassThrough } from './security';

export type ModelTier = 'fast' | 'strong';
export type ProxyEndpointKind = 'onboarding' | 'copilot';

export interface SelectedModelRoute {
  provider: LlmProvider;
  model: string;
  apiKey: string;
  tier: ModelTier;
  usingByok: boolean;
}

const PROVIDER_ORDER: readonly LlmProvider[] = ['gemini', 'openai', 'anthropic'];

const STRONG_INTENT_PATTERN =
  /법인|성실신고|임원\s*보수|세무|증여|상속|출구\s*전략|유상감자|가수금|plan\s*b|플랜\s*b|시나리오\s*비교|what[\s-]*if|스트레스|대공황|금융위기|닷컴|피부양자|건보\s*절벽|건보료|건강보험|재직자\s*감액|gross[\s-]*up|연금소득\s*종합과세/i;

export function getProvidersConfigured(config: ApiConfig): Record<LlmProvider, boolean> {
  return {
    gemini: config.apiKeys.gemini.length > 0,
    openai: config.apiKeys.openai.length > 0,
    anthropic: config.apiKeys.anthropic.length > 0,
  };
}

export function classifyModelTier(endpoint: ProxyEndpointKind, userMessage: string): ModelTier {
  if (endpoint === 'onboarding') return 'fast';
  return STRONG_INTENT_PATTERN.test(userMessage) ? 'strong' : 'fast';
}

export function selectModelRoute(params: {
  endpoint: ProxyEndpointKind;
  userMessage: string;
  config: ApiConfig;
  byok?: ByokPassThrough;
  allowMockWithoutKey?: boolean;
}): SelectedModelRoute | null {
  const tier = classifyModelTier(params.endpoint, params.userMessage);

  if (params.byok) {
    return {
      provider: params.byok.provider,
      model: params.byok.model || params.config.models[params.byok.provider][tier],
      apiKey: params.byok.apiKey,
      tier,
      usingByok: true,
    };
  }

  for (const provider of PROVIDER_ORDER) {
    const key = params.config.apiKeys[provider];
    if (key) {
      return {
        provider,
        model: params.config.models[provider][tier],
        apiKey: key,
        tier,
        usingByok: false,
      };
    }
  }

  if (params.allowMockWithoutKey) {
    return {
      provider: 'gemini',
      model: params.config.models.gemini[tier],
      apiKey: '',
      tier,
      usingByok: false,
    };
  }

  return null;
}

export function selectOcrRoute(params: {
  config: ApiConfig;
  byok?: ByokPassThrough;
  allowMockWithoutKey?: boolean;
}): SelectedModelRoute | null {
  if (params.byok) {
    return {
      provider: params.byok.provider,
      model: params.byok.model || params.config.models[params.byok.provider].fast,
      apiKey: params.byok.apiKey,
      tier: 'fast',
      usingByok: true,
    };
  }

  if (params.config.ocrProvider && params.config.apiKeys[params.config.ocrProvider]) {
    const p = params.config.ocrProvider;
    return {
      provider: p,
      model: params.config.models[p].fast,
      apiKey: params.config.apiKeys[p],
      tier: 'fast',
      usingByok: false,
    };
  }

  for (const provider of PROVIDER_ORDER) {
    const key = params.config.apiKeys[provider];
    if (key) {
      return {
        provider,
        model: params.config.models[provider].fast,
        apiKey: key,
        tier: 'fast',
        usingByok: false,
      };
    }
  }

  if (params.allowMockWithoutKey) {
    return {
      provider: 'gemini',
      model: params.config.models.gemini.fast,
      apiKey: '',
      tier: 'fast',
      usingByok: false,
    };
  }

  return null;
}
