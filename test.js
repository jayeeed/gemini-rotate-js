import "dotenv/config";
import { GeminiRotationClient } from "./src/index.js";

async function main() {
  console.log("=== gemini_rotate_js Smoke Test ===\n");

  try {
    const client = new GeminiRotationClient();

    console.log(`✅ Client initialized with ${client.apiKeys.length} API key(s)`);
    console.log(`✅ Models: ${client.models.join(", ")}\n`);

    // --- Async test ---
    console.log("--- Async generateContent ---");
    const response = await client.generateContent("Say hello in one sentence.");
    console.log(`✅ Response: ${response.text}`);

    if (response.usageMetadata) {
      console.log(`   Input tokens:  ${response.usageMetadata.promptTokenCount || 0}`);
      console.log(`   Output tokens: ${response.usageMetadata.candidatesTokenCount || 0}`);
      console.log(`   Total cost:    $${response.usageMetadata.totalCost || 0}`);
    }

    console.log(`   Client ID: ${response.clientId}`);
    console.log(`   Model:     ${response.model}`);

    // --- Sync-named test ---
    console.log("\n--- generateContentSync (same as async in JS) ---");
    const response2 = await client.generateContentSync(
      "What is 2 + 2? Answer in one word."
    );
    console.log(`✅ Response: ${response2.text}`);

    if (response2.usageMetadata) {
      console.log(`   Input tokens:  ${response2.usageMetadata.promptTokenCount || 0}`);
      console.log(`   Output tokens: ${response2.usageMetadata.candidatesTokenCount || 0}`);
      console.log(`   Total cost:    $${response2.usageMetadata.totalCost || 0}`);
    }

    console.log(`   Client ID: ${response2.clientId}`);
    console.log(`   Model:     ${response2.model}`);

    console.log("\n=== All tests passed ===");
  } catch (error) {
    console.error(`❌ Error: ${error.message}`);
    process.exit(1);
  }
}

main();
