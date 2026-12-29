export interface AiProviderInfo {
  id: string;
  name: string;
  kind: 'model_api' | 'webhook' | 'cloud_model';
  usedFor: string[];
}

/**
 * Providers the backend can send personal data to. The consent screen names
 * this list. Keys that are unset still appear so the app can disclose them
 * before a later configuration change starts sending data.
 */
export function listAiProviders(): AiProviderInfo[] {
  return [
    {
      id: 'gemini',
      name: 'Google Gemini',
      kind: 'model_api',
      usedFor: [
        'SupraLeo assistant',
        'Shop assistant',
        'Website chat and SMS AI replies',
        'Lead drafts, summaries, and coaching',
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      kind: 'model_api',
      usedFor: ['Deal Desk analysis when OpenAI is configured'],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      kind: 'model_api',
      usedFor: [
        'SupraLeo fallback replies',
        'Deal Desk analysis',
        'Suprah Meet summaries when Anthropic is selected',
      ],
    },
    {
      id: 'grok_webhook',
      name: 'Grok webhook',
      kind: 'webhook',
      usedFor: ['SupraSpace channel messages forwarded to the configured Grok agent webhook'],
    },
    {
      id: 'groq',
      name: 'Groq',
      kind: 'model_api',
      usedFor: ['SupraLeo fallback and transcription', 'Customer shop AI when that route is enabled'],
    },
    {
      id: 'aws_bedrock',
      name: 'AWS Bedrock',
      kind: 'cloud_model',
      usedFor: ['Suprah Meet AI summaries'],
    },
  ];
}
