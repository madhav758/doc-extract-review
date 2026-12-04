import OpenAI from "openai";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL || "openai/gpt-4o-mini";

let cachedClient: OpenAI | null = null;

export function getOpenRouterClient(): OpenAI {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not set in apps/backend/.env");
  }

  if (!cachedClient) {
    cachedClient = new OpenAI({
      baseURL: OPENROUTER_BASE_URL,
      apiKey,
      defaultHeaders: {
        "X-Title": "Contest AI Document Extractor",
      },
    });
  }

  return cachedClient;
}

export async function callOpenRouterJson(params: {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
}): Promise<{ model: string; rawContent: string }> {
  const client = getOpenRouterClient();
  const model = params.model || DEFAULT_OPENROUTER_MODEL;

  const response = await client.chat.completions.create({
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userPrompt },
    ],
  });

  const rawContent = response.choices[0]?.message?.content;
  if (!rawContent) {
    throw new Error(`OpenRouter returned an empty response for model ${model}`);
  }

  return {
    model: response.model || model,
    rawContent,
  };
}
