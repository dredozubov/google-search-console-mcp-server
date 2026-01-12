/**
 * Batch Inspect URLs Tool
 * Inspect multiple URLs at once for indexing status
 */

import { google } from 'googleapis';
import { OAuth2Client } from '../types/index.js';
import { handleApiError, retryWithBackoff, validateSiteUrl, SearchConsoleError } from '../utils/error-handler.js';

export const name = 'batch_inspect_urls';

export const description =
  'Inspect multiple URLs at once for indexing status. Returns detailed inspection results with summary statistics.';

export const inputSchema = {
  type: 'object',
  properties: {
    siteUrl: {
      type: 'string',
      description: 'The site URL (e.g., "https://example.com/" or "sc-domain:example.com")',
    },
    urls: {
      type: 'array',
      items: { type: 'string' },
      description: 'Array of full URLs to inspect (max 50)',
    },
    concurrency: {
      type: 'number',
      description: 'Number of parallel requests (default: 5, max: 10)',
      default: 5,
    },
  },
  required: ['siteUrl', 'urls'],
};

interface BatchInspectionRequest {
  siteUrl: string;
  urls: string[];
  concurrency?: number;
}

interface SingleInspectionResult {
  url: string;
  indexingStatus: string;
  coverageState: string;
  lastCrawlTime?: string;
  crawledAs?: string;
  robotsTxtState?: string;
  pageFetchState?: string;
  googleCanonical?: string;
  mobileUsability?: string;
  issues: string[];
  error?: string;
}

interface BatchInspectionResponse {
  summary: {
    total: number;
    indexed: number;
    notIndexed: number;
    errors: number;
    crawledByMobile: number;
    crawledByDesktop: number;
  };
  results: SingleInspectionResult[];
}

/**
 * Process URLs with controlled concurrency
 */
async function processWithConcurrency<T, R>(
  items: T[],
  processor: (item: T) => Promise<R>,
  concurrency: number
): Promise<R[]> {
  const results: R[] = [];
  const executing: Promise<void>[] = [];

  for (const item of items) {
    const promise = processor(item).then((result) => {
      results.push(result);
    });

    executing.push(promise);

    if (executing.length >= concurrency) {
      await Promise.race(executing);
      // Remove completed promises
      const completed = executing.filter((p) => {
        // Check if promise is settled
        let settled = false;
        p.then(() => { settled = true; }).catch(() => { settled = true; });
        return settled;
      });
      executing.splice(0, executing.length, ...executing.filter((p) => !completed.includes(p)));
    }
  }

  await Promise.all(executing);
  return results;
}

/**
 * Inspect a single URL and return formatted result
 */
async function inspectSingleUrl(
  searchconsole: any,
  siteUrl: string,
  inspectionUrl: string
): Promise<SingleInspectionResult> {
  try {
    const response = await retryWithBackoff(async () => {
      return await searchconsole.urlInspection.index.inspect({
        requestBody: {
          inspectionUrl,
          siteUrl,
        },
      });
    });

    const indexStatus = response.data.inspectionResult?.indexStatusResult;
    const mobileUsability = response.data.inspectionResult?.mobileUsabilityResult;

    const issues: string[] = [];

    // Collect indexing issues
    if (indexStatus?.verdict === 'FAIL' || indexStatus?.verdict === 'NEUTRAL') {
      if (indexStatus?.coverageState) {
        issues.push(`Coverage: ${indexStatus.coverageState}`);
      }
    }

    // Collect mobile usability issues
    if (mobileUsability?.issues) {
      mobileUsability.issues.forEach((issue: any) => {
        if (issue.message) {
          issues.push(`Mobile: ${issue.message}`);
        }
      });
    }

    return {
      url: inspectionUrl,
      indexingStatus: indexStatus?.verdict || 'UNKNOWN',
      coverageState: indexStatus?.coverageState || 'UNKNOWN',
      lastCrawlTime: indexStatus?.lastCrawlTime,
      crawledAs: indexStatus?.crawledAs,
      robotsTxtState: indexStatus?.robotsTxtState,
      pageFetchState: indexStatus?.pageFetchState,
      googleCanonical: indexStatus?.googleCanonical,
      mobileUsability: mobileUsability?.verdict || 'UNKNOWN',
      issues,
    };
  } catch (error: any) {
    return {
      url: inspectionUrl,
      indexingStatus: 'ERROR',
      coverageState: 'ERROR',
      mobileUsability: 'ERROR',
      issues: [],
      error: error.message || 'Unknown error',
    };
  }
}

/**
 * Handler for batch URL inspection
 */
export async function handler(args: BatchInspectionRequest, authClient: OAuth2Client) {
  const searchconsole = google.searchconsole({ version: 'v1', auth: authClient });

  const { siteUrl, urls, concurrency = 5 } = args;

  // Validate inputs
  validateSiteUrl(siteUrl);

  if (!urls || !Array.isArray(urls) || urls.length === 0) {
    throw new SearchConsoleError(
      'URLs array is required and must not be empty',
      400,
      'Please provide an array of URLs to inspect'
    );
  }

  if (urls.length > 50) {
    throw new SearchConsoleError(
      'Too many URLs',
      400,
      'Maximum of 50 URLs can be inspected in a single batch request'
    );
  }

  // Validate each URL format
  const invalidUrls: string[] = [];
  for (const url of urls) {
    try {
      new URL(url);
    } catch {
      invalidUrls.push(url);
    }
  }

  if (invalidUrls.length > 0) {
    throw new SearchConsoleError(
      'Invalid URL format',
      400,
      `The following URLs are invalid: ${invalidUrls.slice(0, 5).join(', ')}${invalidUrls.length > 5 ? '...' : ''}`
    );
  }

  // Limit concurrency
  const effectiveConcurrency = Math.min(Math.max(1, concurrency), 10);

  try {
    // Process all URLs with concurrency control
    const results = await processWithConcurrency(
      urls,
      (url) => inspectSingleUrl(searchconsole, siteUrl, url),
      effectiveConcurrency
    );

    // Calculate summary statistics
    const summary = {
      total: results.length,
      indexed: results.filter((r) => r.indexingStatus === 'PASS').length,
      notIndexed: results.filter((r) => r.indexingStatus === 'FAIL' || r.indexingStatus === 'NEUTRAL').length,
      errors: results.filter((r) => r.indexingStatus === 'ERROR').length,
      crawledByMobile: results.filter((r) => r.crawledAs === 'MOBILE').length,
      crawledByDesktop: results.filter((r) => r.crawledAs === 'DESKTOP').length,
    };

    const response: BatchInspectionResponse = {
      summary,
      results,
    };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response, null, 2),
        },
      ],
    };
  } catch (error: any) {
    handleApiError(error, 'batch inspect URLs');
  }
}
