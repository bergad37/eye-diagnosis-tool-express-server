import axios from "axios";
import fs from "fs";
import FormData from "form-data";

// Render free-tier services spin down when idle. The first request wakes the
// Python AI service (and the HuggingFace Space it calls), which can take
// 40-60s — during which Render's router returns 502/503 or the connection is
// refused. Without retries that surfaces to the user as a hard failure, even
// though the request would succeed a few seconds later. So we retry with
// backoff and use a generous per-attempt timeout.
const MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 120000);
// Delay before attempts 2..5 (ms). Cumulative ~58s — enough for a cold start.
const BACKOFFS_MS = [4000, 8000, 16000, 30000];

const RETRYABLE_STATUS = new Set([502, 503, 504]);
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryable(err) {
  if (err.response) return RETRYABLE_STATUS.has(err.response.status);
  return RETRYABLE_CODES.has(err.code) || /timeout/i.test(err.message || "");
}

export const sendToAI = async (filePath) => {
  const url = process.env.AI_API_URL;
  if (!url) {
    // Misconfiguration (e.g. env var not set on Render) — fail loudly, not as a
    // generic "AI processing failed".
    throw new Error(
      "AI_API_URL is not set — the Express server cannot reach the Python AI service."
    );
  }

  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // A read stream can only be consumed once, so build a fresh one per attempt.
    const formData = new FormData();
    formData.append("file", fs.createReadStream(filePath));

    try {
      const response = await axios.post(url, formData, {
        headers: formData.getHeaders(),
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      });
      return response.data;
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      console.error(
        `[ai.service] attempt ${attempt}/${MAX_ATTEMPTS} to ${url} failed:`,
        status ? `HTTP ${status}` : err.code || err.message
      );
      if (attempt < MAX_ATTEMPTS && isRetryable(err)) {
        await sleep(BACKOFFS_MS[attempt - 1]);
        continue;
      }
      break;
    }
  }
  throw lastErr;
};
