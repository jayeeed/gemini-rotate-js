/**
 * Base exception for Gemini Rotation Library
 */
export class GeminiRotationError extends Error {
  constructor(message) {
    super(message);
    this.name = "GeminiRotationError";
  }
}

/**
 * Raised when all available clients fail to generate content.
 */
export class AllClientsFailed extends GeminiRotationError {
  constructor(message) {
    super(message);
    this.name = "AllClientsFailed";
  }
}
