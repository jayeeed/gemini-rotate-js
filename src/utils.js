import { createLogger } from "./logger.js";

const logger = createLogger("utils");

/**
 * Retrieves all environment variables starting with GEMINI_API_KEY_
 * and returns a list of their values, preserving order.
 * Also checks for GEMINI_API_KEY (without suffix).
 *
 * @returns {string[]}
 */
export function getGeminiApiKeys() {
  const keys = [];

  const singleKey = process.env.GEMINI_API_KEY;
  if (singleKey) {
    keys.push(singleKey);
  }

  let i = 1;
  while (true) {
    const key = process.env[`GEMINI_API_KEY_${i}`];
    if (key) {
      keys.push(key);
      i++;
    } else {
      break;
    }
  }

  // Preserve order while removing duplicates and empty strings
  const uniqueKeys = [...new Map(keys.filter(Boolean).map((k) => [k, k])).values()];

  if (uniqueKeys.length === 0) {
    logger.warn("No GEMINI_API_KEY found in environment variables.");
  }

  return uniqueKeys;
}

/**
 * Retrieves the list of Gemini models from the environment variable GEMINI_MODELS.
 * If not found, returns the user-defined default list.
 *
 * @returns {string[]}
 */
export function getGeminiModels() {
  const defaultModels = [
    "gemini-3.5-flash",
    "gemini-3.1-flash-lite",
    "gemini-3-flash-preview",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemma-4-26b-a4b-it",
    "gemma-4-31b-it",
  ];

  const envModelsStr = process.env.GEMINI_MODELS;
  if (envModelsStr) {
    try {
      const models = JSON.parse(envModelsStr);
      if (Array.isArray(models)) {
        return models;
      } else {
        logger.warn("GEMINI_MODELS is not a JSON array. Using default models.");
      }
    } catch {
      logger.warn("Failed to parse GEMINI_MODELS. Using default models.");
    }
  }

  return defaultModels;
}
