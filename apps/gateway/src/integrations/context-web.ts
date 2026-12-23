import type { IntegrationHandler } from "./integration-routing.js";
import ContextDev from "context.dev";
import type { WebSearchResponse as ProviderSearchResponse, WebScrapeResponse } from "context.dev/resources/web";
import { validatePublicWebUrl } from "@tandoor/shared/web-url";
import { isRecord } from "@tandoor/shared/validation";
import {
  isWebFreshness,
  WEB_LIMITS,
  type WebFreshness,
  type WebSearchResponse,
  type WebFetchResponse,
} from "@tandoor/shared/web-contract";

type ContextWebClient = Pick<ContextDev["web"], "search" | "scrape">;
class InvalidWebRequest extends Error {}

interface FindPayload {
  query: string;
  limit: number;
  freshness?: WebFreshness;
}

interface FetchPayload {
  url: string;
}

function safeString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function isIntegerWithin(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum;
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  let bytes = 0;
  let end = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) return { text: value.slice(0, end), truncated: true };
    bytes += characterBytes;
    end += character.length;
  }
  return { text: value, truncated: false };
}

function parseFindPayload(value: unknown): FindPayload {
  if (!isRecord(value)) {
    throw new InvalidWebRequest("The web search request is invalid.");
  }
  const query = value.query;
  const limit = value.limit;
  if (
    typeof query !== "string" ||
    query.trim().length === 0 ||
    query.length > WEB_LIMITS.queryLength ||
    !isIntegerWithin(limit, 1, WEB_LIMITS.resultCount)
  ) {
    throw new InvalidWebRequest("The web search request is invalid.");
  }
  if (value.freshness !== undefined && !isWebFreshness(value.freshness)) {
    throw new InvalidWebRequest("The web search request is invalid.");
  }
  return {
    query: query.trim(),
    limit,
    ...(isWebFreshness(value.freshness) ? { freshness: value.freshness } : {}),
  };
}

function parseFetchPayload(value: unknown): FetchPayload {
  if (!isRecord(value) || typeof value.url !== "string" || value.url.length > WEB_LIMITS.fetchUrlLength) {
    throw new InvalidWebRequest("The web fetch request is invalid.");
  }
  try {
    return { url: validatePublicWebUrl(value.url) };
  } catch (error) {
    throw new InvalidWebRequest(error instanceof Error ? error.message : "The web fetch URL is invalid.");
  }
}

function minimizeSearchResponse(response: ProviderSearchResponse): WebSearchResponse {
  const results = response.results.slice(0, WEB_LIMITS.resultCount).flatMap((result) => {
    const url = safeString(result.url, WEB_LIMITS.fetchUrlLength);
    if (!url || !/^https?:\/\//i.test(url)) return [];
    return [{
      title: safeString(result.title, 300) ?? "",
      url,
      description: safeString(result.description, WEB_LIMITS.descriptionLength) ?? "",
      relevance: safeString(result.relevance, 20) ?? "",
    }];
  });
  return {
    query: safeString(response.query, WEB_LIMITS.queryLength) ?? "",
    results,
    requestId: safeString(response.request_id, 100) ?? "",
    partial: response.partial === true,
  };
}

function minimizeScrapeResponse(response: WebScrapeResponse, requestedUrl: string): WebFetchResponse {
  let content: WebFetchResponse["content"];
  if (response.markdown.success === true && typeof response.markdown.data === "string") {
    const bounded = truncateUtf8(response.markdown.data, WEB_LIMITS.fetchOutputBytes);
    content = {
      success: true,
      markdown: bounded.text,
      truncated: bounded.truncated,
    };
  } else {
    content = {
      success: false,
      code: safeString(response.markdown.error_code, 100) ?? "",
      message: safeString(response.markdown.message, 300) ?? "",
    };
  }
  return {
    url: safeString(response.url, WEB_LIMITS.fetchUrlLength) ?? requestedUrl,
    content,
    title: safeString(response.metadata.title, 300) ?? "",
    requestId: safeString(response.request_id, 100) ?? "",
    partial: response.isPartial === true,
  };
}

function safeProviderError(error: unknown): string {
  if (isRecord(error) && typeof error.status === "number") {
    return `Context.dev returned HTTP ${error.status}.`;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return "The Context.dev request was cancelled or timed out.";
  }
  return "The Context.dev request failed. Check the API key, quota, or try again later.";
}

/** Runs Context.dev calls in the gateway so the shared API key never enters worker containers. */
export class ContextWebService {
  private readonly client: ContextWebClient | undefined;

  constructor(apiKey?: string, client?: ContextWebClient) {
    this.client =
      client ??
      (apiKey?.trim()
        ? new ContextDev({
            apiKey: apiKey.trim(),
            timeout: 100_000,
            maxRetries: 0,
            logLevel: "off",
          }).web
        : undefined);
  }

  readonly operations = {
    find: (_scope, request, signal) => this.run(async (client) => {
      const payload = parseFindPayload(request.payload);
      const response = await client.search(
        {
          query: payload.query,
          numResults: payload.limit,
          descriptionMaxCharacters: WEB_LIMITS.descriptionLength,
          ...(payload.freshness ? { freshness: payload.freshness } : {}),
        },
        { signal, timeout: 35_000, maxRetries: 0 },
      );
      return JSON.stringify(minimizeSearchResponse(response));
    }),
    fetch: (_scope, request, signal) => this.run(async (client) => {
      const payload = parseFetchPayload(request.payload);
      const response = await client.scrape(
        {
          url: payload.url,
          formats: { markdown: true },
          markdownParams: { includeLinks: true, includeImages: false },
          sharedParams: { mainContentOnly: true },
          maxAgeMs: 0,
          timeoutOpts: { milliseconds: 75_000, behavior: "return-partial" },
        },
        { signal, timeout: 90_000, maxRetries: 0 },
      );
      return JSON.stringify(minimizeScrapeResponse(response, payload.url));
    }),
  } satisfies Record<string, IntegrationHandler>;

  private async run(operation: (client: ContextWebClient) => Promise<string>): Promise<string> {
    if (!this.client) throw new Error("Context.dev web access is not configured.");
    try {
      return await operation(this.client);
    } catch (error) {
      if (error instanceof InvalidWebRequest) throw error;
      throw new Error(safeProviderError(error));
    }
  }
}
