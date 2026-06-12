import { GoogleGenAI } from "@google/genai";
import { getGeminiApiKeys, getGeminiModels } from "./utils.js";
import { AllClientsFailed } from "./exceptions.js";
import { createLogger } from "./logger.js";

const logger = createLogger("client");

// ---------------------------------------------------------------------------
// LangSmith tracing — optional dependency
// ---------------------------------------------------------------------------
let traceable = null;
let getCurrentRunTree = null;

try {
  const lsTraceable = await import("langsmith/traceable");
  traceable = lsTraceable.traceable;
  getCurrentRunTree = lsTraceable.getCurrentRunTree;
} catch {
  // langsmith not installed or import failed — tracing disabled
}

// ---------------------------------------------------------------------------
// Helper: format API errors into concise strings
// ---------------------------------------------------------------------------

/**
 * Extracts a concise error message from a Google GenAI API error.
 *
 * @param {Error} e
 * @returns {string}
 */
function formatError(e) {
  const status = e.status || e.code || "";
  const statusText = e.statusText || "";
  const message = e.message || String(e);

  // Try to extract JSON error details
  try {
    const match = message.match(/\{[\s\S]*"error"[\s\S]*\}/);
    if (match) {
      const details = JSON.parse(match[0]);
      if (details.error && details.error.message) {
        return `${status} ${statusText}. ${details.error.message}`.trim();
      }
    }
  } catch {
    // Fall through
  }

  if (status) {
    return `${status} ${statusText}. ${message}`.trim();
  }
  return message;
}

// ---------------------------------------------------------------------------
// Helper: determine whether the model should perform reasoning/thinking
// ---------------------------------------------------------------------------

/**
 * Determines whether the model should perform reasoning/thinking.
 * Thinking is only enabled if:
 * 1. The estimated token count of the prompt is > 100 tokens (~400 characters).
 * 2. OR there are any files (images, binary parts, blobs, etc.) sent in the prompt.
 *
 * @param {*} contents
 * @returns {boolean}
 */
function shouldThink(contents) {
  if (contents == null) return false;

  function isFileLike(item) {
    if (item == null) return false;
    if (typeof item === "string") return false;
    if (typeof item === "object") {
      // Simple text part
      if (item.text !== undefined && Object.keys(item).length === 1) return false;
      // Buffer / Uint8Array
      if (Buffer.isBuffer(item) || item instanceof Uint8Array) return true;
      // Has inlineData or fileData — it's a file
      if (item.inlineData || item.fileData) return true;
      // Dict with no text key — treat as file-like
      if (item.text === undefined) return true;
    }
    return false;
  }

  let totalCharCount = 0;
  let hasFiles = false;
  const items = Array.isArray(contents) ? contents : [contents];

  for (const item of items) {
    // Content object with parts array
    if (item && item.parts && Array.isArray(item.parts)) {
      for (const part of item.parts) {
        if (isFileLike(part)) {
          hasFiles = true;
        } else if (part && part.text) {
          totalCharCount += part.text.length;
        } else if (typeof part === "string") {
          totalCharCount += part.length;
        }
      }
    } else if (isFileLike(item)) {
      hasFiles = true;
    } else if (typeof item === "string") {
      totalCharCount += item.length;
    } else if (item && typeof item === "object") {
      if (item.parts) {
        const parts = Array.isArray(item.parts) ? item.parts : [item.parts];
        for (const part of parts) {
          if (isFileLike(part)) {
            hasFiles = true;
          } else if (part && typeof part === "object" && part.text) {
            totalCharCount += String(part.text).length;
          } else if (typeof part === "string") {
            totalCharCount += part.length;
          }
        }
      } else if (item.text) {
        totalCharCount += String(item.text).length;
      } else {
        hasFiles = true;
      }
    }
  }

  // 1 token is ~4 characters, so 100 tokens is ~400 characters
  const estimatedTokens = totalCharCount / 4.0;
  return hasFiles || estimatedTokens > 100;
}

// ---------------------------------------------------------------------------
// Helper: apply default thinking config for Gemini 3 / thinking models
// ---------------------------------------------------------------------------

/**
 * Applies minimal thinking/reasoning config by default to Gemini 3 and thinking models,
 * unless reasoning is explicitly set by the user or the prompt length > 100 tokens or contains files.
 *
 * @param {string} model
 * @param {object|null} config
 * @param {*} contents
 * @returns {object|null}
 */
function applyDefaultThinkingConfig(model, config, contents) {
  // If user already set thinkingConfig, don't override
  if (config && typeof config === "object") {
    if (config.thinkingConfig !== undefined) return config;
  }

  const isGemini3 = model.includes("gemini-3");
  const isThinkingModel = model.includes("thinking");

  if (!isGemini3 && !isThinkingModel) return config;

  // Enable full reasoning if prompt exceeds token threshold or has files
  if (shouldThink(contents)) return config;

  // Otherwise, minimize/disable reasoning by default
  const defaultThinking = { thinkingBudget: 0 };

  if (config == null) {
    return { thinkingConfig: defaultThinking };
  }

  return { ...config, thinkingConfig: defaultThinking };
}

// ---------------------------------------------------------------------------
// Helper: calculate Gemini cost per model
// ---------------------------------------------------------------------------

/**
 * Computes pricing per million tokens based on model name.
 * Exact same 7-model pricing table as the Python library.
 *
 * @param {string} model
 * @param {number} inputTokens
 * @param {number} outputTokens
 * @returns {number} Cost in USD
 */
function calculateGeminiCost(model, inputTokens, outputTokens) {
  const modelLower = model.toLowerCase();
  let inputRate, outputRate;

  // 1. gemini-3.5-flash
  if (modelLower.includes("gemini-3.5-flash")) {
    inputRate = 1.5 / 1_000_000;
    outputRate = 9.0 / 1_000_000;
  }
  // 2. gemini-3.1-flash-lite
  else if (modelLower.includes("gemini-3.1-flash-lite")) {
    inputRate = 0.25 / 1_000_000;
    outputRate = 1.5 / 1_000_000;
  }
  // 3. gemini-3-flash-preview
  else if (modelLower.includes("gemini-3-flash-preview")) {
    inputRate = 0.5 / 1_000_000;
    outputRate = 3.0 / 1_000_000;
  }
  // 4. gemini-2.5-flash (but NOT lite)
  else if (modelLower.includes("gemini-2.5-flash") && !modelLower.includes("lite")) {
    inputRate = 0.3 / 1_000_000;
    outputRate = 2.5 / 1_000_000;
  }
  // 5. gemini-2.5-flash-lite
  else if (modelLower.includes("gemini-2.5-flash-lite")) {
    inputRate = 0.1 / 1_000_000;
    outputRate = 0.4 / 1_000_000;
  }
  // 6. gemma-4-26b-a4b-it
  else if (modelLower.includes("gemma-4-26b-a4b-it")) {
    inputRate = 0.0;
    outputRate = 0.0;
  }
  // 7. gemma-4-31b-it
  else if (modelLower.includes("gemma-4-31b-it")) {
    inputRate = 0.0;
    outputRate = 0.0;
  }
  // Fallback default
  else {
    inputRate = 0.075 / 1_000_000;
    outputRate = 0.3 / 1_000_000;
  }

  return inputTokens * inputRate + outputTokens * outputRate;
}

// ---------------------------------------------------------------------------
// Helper: inject totalCost into response's usageMetadata for serialization
// ---------------------------------------------------------------------------

/**
 * Injects totalCost into the response's usageMetadata for easy access.
 *
 * @param {object} response
 * @param {number} cost
 */
function injectCostSerialization(response, cost) {
  if (response && response.usageMetadata) {
    try {
      response.usageMetadata.totalCost = cost;
    } catch {
      // Some response objects may be frozen
    }
  }
}

// ---------------------------------------------------------------------------
// Helper: check if an error is an API error (4xx or 5xx)
// ---------------------------------------------------------------------------

/**
 * Checks whether an error is a retryable API error (client or server error).
 *
 * @param {Error} e
 * @returns {boolean}
 */
function isApiError(e) {
  // @google/genai throws errors with a status property
  if (e.status && typeof e.status === "number") return true;
  // Also check for httpCode or code properties
  if (e.httpCode || e.code) return true;
  // Check error name
  if (e.name === "GoogleGenAIError" || e.name === "ApiError") return true;
  // Check message for HTTP error patterns
  if (e.message && /\b[45]\d{2}\b/.test(e.message)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// GeminiRotationClient
// ---------------------------------------------------------------------------

export class GeminiRotationClient {
  /**
   * Creates a new GeminiRotationClient.
   *
   * @param {object} [options={}]
   * @param {object} [options.tracingExtra] - Extra tracing configuration (tags, metadata) passed to LangSmith.
   */
  constructor(options = {}) {
    const { tracingExtra } = options;

    this.apiKeys = getGeminiApiKeys();
    if (this.apiKeys.length === 0) {
      throw new Error("No Gemini API keys found in environment variables.");
    }

    this.clients = this.apiKeys.map((apiKey) => new GoogleGenAI({ apiKey }));
    this.models = getGeminiModels();

    // LangSmith tracing setup
    this._tracingEnabled = false;
    this._tracingExtra = null;

    const tracingEnvV2 = (process.env.LANGCHAIN_TRACING_V2 || "").toLowerCase();
    const tracingEnvSmith = (process.env.LANGSMITH_TRACING || "").toLowerCase();
    const isTracingEnabled = tracingEnvV2 === "true" || tracingEnvSmith === "true";

    if (traceable && isTracingEnabled) {
      this._tracingEnabled = true;

      const defaultTracingExtra = {
        tags: ["gemini-rotate", "gemini", "nodejs"],
        metadata: {
          integration: "gemini-rotate",
        },
      };

      if (tracingExtra) {
        const tags = [
          ...new Set([...defaultTracingExtra.tags, ...(tracingExtra.tags || [])]),
        ];
        const metadata = {
          ...defaultTracingExtra.metadata,
          ...(tracingExtra.metadata || {}),
        };
        this._tracingExtra = {
          ...defaultTracingExtra,
          ...tracingExtra,
          tags,
          metadata,
        };
      } else {
        this._tracingExtra = defaultTracingExtra;
      }

      logger.info("LangSmith tracing enabled for Gemini rotation client.");
    }
  }

  /**
   * Generates content using rotated clients and model pairs.
   * Iterates through models in pairs (Primary, Secondary).
   * For each pair, iterates through all available API keys.
   *
   * @param {string|Array} contents - The prompt or content to send.
   * @param {object} [config=null] - Generation config (temperature, tools, schema, etc.).
   * @returns {Promise<object>} The generation response.
   * @throws {AllClientsFailed} When all clients and models have been exhausted.
   */
  async generateContent(contents, config = null) {
    const fn = this._generateContentInternal.bind(this);

    if (this._tracingEnabled && traceable) {
      const traced = traceable(fn, {
        name: "GeminiRotationClient.generateContent",
        run_type: "llm",
        tags: this._tracingExtra?.tags,
        metadata: this._tracingExtra?.metadata,
      });
      return traced(contents, config);
    }

    return fn(contents, config);
  }

  /**
   * Generates content synchronously (same as generateContent — returns a Promise in JS).
   * Provided for API naming parity with the Python library.
   *
   * @param {string|Array} contents - The prompt or content to send.
   * @param {object} [config=null] - Generation config.
   * @returns {Promise<object>} The generation response.
   * @throws {AllClientsFailed} When all clients and models have been exhausted.
   */
  async generateContentSync(contents, config = null) {
    const fn = this._generateContentInternal.bind(this);

    if (this._tracingEnabled && traceable) {
      const traced = traceable(fn, {
        name: "GeminiRotationClient.generateContentSync",
        run_type: "llm",
        tags: this._tracingExtra?.tags,
        metadata: this._tracingExtra?.metadata,
      });
      return traced(contents, config);
    }

    return fn(contents, config);
  }

  /**
   * Internal implementation of content generation with rotation and fallback.
   *
   * @param {string|Array} contents
   * @param {object|null} config
   * @returns {Promise<object>}
   * @private
   */
  async _generateContentInternal(contents, config) {
    // Build model groups (pairs)
    const modelGroups = [];
    for (let i = 0; i < this.models.length; i += 2) {
      modelGroups.push(this.models.slice(i, i + 2));
    }

    const totalGroups = modelGroups.length;

    for (let groupIdx = 0; groupIdx < modelGroups.length; groupIdx++) {
      const group = modelGroups[groupIdx];
      const primaryModel = group[0];
      const secondaryModel = group.length > 1 ? group[1] : null;

      logger.info(
        `Processing Model Group ${groupIdx + 1}/${totalGroups}: Primary='${primaryModel}', Secondary='${secondaryModel}'`
      );

      for (let clientIdx = 0; clientIdx < this.clients.length; clientIdx++) {
        const client = this.clients[clientIdx];
        const clientId = `Client-${clientIdx + 1}`;

        // --- Attempt Primary Model ---
        try {
          logger.debug(`[${clientId}] Attempting Primary: ${primaryModel}`);

          const actualConfig = applyDefaultThinkingConfig(primaryModel, config, contents);
          const callParams = { model: primaryModel, contents };
          if (actualConfig != null) {
            callParams.config = actualConfig;
          }

          const response = await client.models.generateContent(callParams);

          logger.info(`[${clientId}] Primary (${primaryModel}) succeeded`);

          this._enrichResponse(response, clientId, primaryModel);

          return response;
        } catch (e) {
          if (!isApiError(e)) throw e;

          logger.warn(
            `[${clientId}] Primary (${primaryModel}) failed: ${formatError(e)}`
          );

          // --- Attempt Secondary Model ---
          if (secondaryModel) {
            try {
              logger.debug(
                `[${clientId}] Attempting Secondary: ${secondaryModel}`
              );

              const actualConfig = applyDefaultThinkingConfig(
                secondaryModel,
                config,
                contents
              );
              const callParams = { model: secondaryModel, contents };
              if (actualConfig != null) {
                callParams.config = actualConfig;
              }

              const response = await client.models.generateContent(callParams);

              logger.info(
                `[${clientId}] Secondary (${secondaryModel}) succeeded`
              );

              this._enrichResponse(response, clientId, secondaryModel);

              return response;
            } catch (e2) {
              if (!isApiError(e2)) throw e2;

              logger.warn(
                `[${clientId}] Secondary (${secondaryModel}) failed: ${formatError(e2)}`
              );
            }
          }
        }
      }
    }

    throw new AllClientsFailed(
      `All ${this.clients.length} clients failed across all ${this.models.length} models.`
    );
  }

  /**
   * Enriches a successful response with client/model info, cost calculation,
   * and LangSmith trace metadata.
   *
   * @param {object} response
   * @param {string} clientId
   * @param {string} model
   * @private
   */
  _enrichResponse(response, clientId, model) {
    // Attach client and model info
    try {
      response.clientId = clientId;
      response.model = model;
    } catch {
      // Response may be frozen in some SDK versions
    }

    // Calculate and inject cost
    const usage = response.usageMetadata;
    if (usage) {
      const inputTokens = usage.promptTokenCount || 0;
      const outputTokens = usage.candidatesTokenCount || 0;
      const totalTokens = usage.totalTokenCount || 0;
      const cost = calculateGeminiCost(model, inputTokens, outputTokens);

      injectCostSerialization(response, cost);

      // Update LangSmith run tree if available
      if (this._tracingEnabled && getCurrentRunTree) {
        try {
          const runTree = getCurrentRunTree();
          if (runTree) {
            const usageMetadata = {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              total_tokens: totalTokens,
              total_cost: cost,
            };

            runTree.outputs = {
              output: response.text,
              usage_metadata: usageMetadata,
            };

            runTree.metadata = {
              ...(runTree.metadata || {}),
              usage_metadata: usageMetadata,
              succeeded_client: clientId,
              succeeded_model: model,
              ls_model_name: model,
              ls_provider: "google",
            };

            if (typeof runTree.patch === "function") {
              runTree.patch();
            }
          }
        } catch {
          // Tracing failure should not break content generation
        }
      }
    }
  }
}
