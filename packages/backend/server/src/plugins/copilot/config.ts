import serverNativeModule from '@affine/server-native';
import { z } from 'zod';

import { defineNativeModuleConfig, StorageProviderConfig } from '../../base';

export type ProviderSpecificConfig = Record<string, unknown>;

export const CopilotGenerationLimitsSchema = z.object({
  maxOutputTokens: z.number().int().positive().max(1_000_000).nullable(),
  maxToolSteps: z.number().int().min(1).max(20),
});

export type CopilotGenerationLimits = z.infer<
  typeof CopilotGenerationLimitsSchema
>;

export type RustRequestMiddleware =
  | 'normalize_messages'
  | 'clamp_max_tokens'
  | 'tool_schema_rewrite'
  | 'openai_request_compat'
  | 'omit_tool_choice';

export type RustStreamMiddleware =
  | 'stream_event_normalize'
  | 'citation_indexing';

export type NodeTextMiddleware =
  | 'citation_footnote'
  | 'callout'
  | 'thinking_format';

export type ProviderMiddlewareConfig = {
  rust?: { request?: RustRequestMiddleware[]; stream?: RustStreamMiddleware[] };
  node?: { text?: NodeTextMiddleware[] };
};

export type CopilotProviderProfile = {
  id: string;
  type: string;
  enabled?: boolean;
  models?: string[];
  config: ProviderSpecificConfig;
};

declare global {
  interface AppConfigSchema {
    copilot: {
      enabled: boolean;
      generationLimits: ConfigItem<CopilotGenerationLimits>;
      byok: {
        enabled: ConfigItem<boolean>;
        allowedProviders: ConfigItem<
          Array<'openai' | 'anthropic' | 'gemini' | 'fal'>
        >;
        allowCustomEndpoint: ConfigItem<boolean>;
        allowPrivateEndpoint: ConfigItem<boolean>;
      };
      unsplash: ConfigItem<{
        key: string;
      }>;
      exa: ConfigItem<{
        key: string;
      }>;
      storage: ConfigItem<StorageProviderConfig>;
      providers: {
        profiles: ConfigItem<CopilotProviderProfile[]>;
      };
    };
  }
}

defineNativeModuleConfig(
  'copilot',
  serverNativeModule.appConfigDescriptors('copilot'),
  serverNativeModule.validateAppConfigValue,
  {
    generationLimits: {
      desc: 'Server-side text and structured-output limits. Null output tokens preserves the provider default; tool steps cannot exceed 20.',
      default: { maxOutputTokens: null, maxToolSteps: 20 },
      shape: CopilotGenerationLimitsSchema,
    },
    unsplash: {
      desc: 'The config for the unsplash key.',
      default: {
        key: '',
      },
    },
    exa: {
      desc: 'The config for the exa web search key.',
      default: {
        key: '',
      },
    },
  }
);
