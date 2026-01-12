/**
 * Find Quick Wins Tool
 * Identify keywords ranking just off page 1 with optimization potential
 */

import { google } from 'googleapis';
import { OAuth2Client } from '../types/index.js';
import { handleApiError, retryWithBackoff, validateSiteUrl, validateDateRange, SearchConsoleError } from '../utils/error-handler.js';

export const name = 'find_quick_wins';

export const description =
  'Find keywords ranking in positions 4-20 with high impressions - these are quick win opportunities where small optimizations could significantly boost traffic.';

export const inputSchema = {
  type: 'object',
  properties: {
    siteUrl: {
      type: 'string',
      description: 'The site URL (e.g., "https://example.com/" or "sc-domain:example.com")',
    },
    startDate: {
      type: 'string',
      description: 'Start date for data range (YYYY-MM-DD)',
    },
    endDate: {
      type: 'string',
      description: 'End date for data range (YYYY-MM-DD)',
    },
    positionRange: {
      type: 'array',
      items: { type: 'number' },
      description: 'Position range to consider as quick wins [min, max] (default: [4, 20])',
      default: [4, 20],
    },
    minImpressions: {
      type: 'number',
      description: 'Minimum impressions to consider (default: 100)',
      default: 100,
    },
    minClicks: {
      type: 'number',
      description: 'Minimum clicks to consider (default: 0)',
      default: 0,
    },
    maxCtr: {
      type: 'number',
      description: 'Maximum CTR percentage to include - keywords with higher CTR are already optimized (default: 5)',
      default: 5,
    },
    rowLimit: {
      type: 'number',
      description: 'Maximum results to return (default: 100, max: 500)',
      default: 100,
    },
  },
  required: ['siteUrl', 'startDate', 'endDate'],
};

interface QuickWinsRequest {
  siteUrl: string;
  startDate: string;
  endDate: string;
  positionRange?: number[];
  minImpressions?: number;
  minClicks?: number;
  maxCtr?: number;
  rowLimit?: number;
}

interface QuickWinOpportunity {
  query: string;
  page: string;
  position: number;
  impressions: number;
  clicks: number;
  ctr: number;
  opportunityScore: number;
  potentialClicksGain: number;
  recommendation: string;
}

/**
 * Calculate expected CTR based on position
 * Based on industry average CTR curves
 */
function getExpectedCtr(position: number): number {
  // Approximate CTR by position (industry averages)
  const ctrByPosition: { [key: number]: number } = {
    1: 0.30,
    2: 0.15,
    3: 0.10,
    4: 0.07,
    5: 0.05,
    6: 0.04,
    7: 0.03,
    8: 0.03,
    9: 0.02,
    10: 0.02,
  };

  if (position <= 10) {
    return ctrByPosition[Math.round(position)] || 0.02;
  }
  // Position 11-20: gradually decreasing
  return Math.max(0.005, 0.02 - (position - 10) * 0.001);
}

/**
 * Generate recommendation based on position and metrics
 */
function generateRecommendation(position: number, ctr: number, impressions: number): string {
  const expectedCtr = getExpectedCtr(position);
  const ctrGap = expectedCtr - ctr;

  if (position >= 4 && position <= 10) {
    if (ctrGap > 0.02) {
      return 'Optimize title/meta description to improve CTR - already on page 1';
    }
    return 'On page 1 - focus on content quality to move higher';
  } else if (position > 10 && position <= 15) {
    return 'Just off page 1 - add internal links and enhance content depth';
  } else {
    return 'Page 2+ - comprehensive content update and backlink building recommended';
  }
}

/**
 * Handler for finding quick wins
 */
export async function handler(args: QuickWinsRequest, authClient: OAuth2Client) {
  const searchconsole = google.searchconsole({ version: 'v1', auth: authClient });

  const {
    siteUrl,
    startDate,
    endDate,
    positionRange = [4, 20],
    minImpressions = 100,
    minClicks = 0,
    maxCtr = 5,
    rowLimit = 100,
  } = args;

  // Validate inputs
  validateSiteUrl(siteUrl);
  validateDateRange(startDate, endDate);

  if (positionRange.length !== 2 || positionRange[0] >= positionRange[1]) {
    throw new SearchConsoleError(
      'Invalid position range',
      400,
      'positionRange must be an array of [min, max] where min < max'
    );
  }

  if (rowLimit < 1 || rowLimit > 500) {
    throw new SearchConsoleError(
      'Invalid row limit',
      400,
      'rowLimit must be between 1 and 500'
    );
  }

  const [minPosition, maxPosition] = positionRange;

  try {
    // Fetch query data with page dimension to know which page ranks
    const response = await retryWithBackoff(async () => {
      return await searchconsole.searchanalytics.query({
        siteUrl,
        requestBody: {
          startDate,
          endDate,
          dimensions: ['query', 'page'],
          rowLimit: 5000, // Fetch more to filter down
        },
      });
    });

    const rows = response.data.rows || [];

    // Filter and score opportunities
    const opportunities: QuickWinOpportunity[] = [];

    for (const row of rows) {
      const [query, page] = row.keys || [];
      const position = row.position || 0;
      const impressions = row.impressions || 0;
      const clicks = row.clicks || 0;
      const ctr = row.ctr || 0;
      const ctrPercent = ctr * 100;

      // Apply filters
      if (position < minPosition || position > maxPosition) continue;
      if (impressions < minImpressions) continue;
      if (clicks < minClicks) continue;
      if (ctrPercent > maxCtr) continue;

      // Calculate opportunity score
      // Higher score = better opportunity
      // Factors: high impressions, position close to page 1, low current CTR
      const expectedCtr = getExpectedCtr(position);
      const ctrGap = Math.max(0, expectedCtr - ctr);
      const positionFactor = 1 / Math.log2(position + 1); // Higher for lower positions

      // Opportunity score combines all factors
      const opportunityScore = impressions * ctrGap * positionFactor * 100;

      // Estimate potential clicks gain if moved to position 3
      const targetCtr = getExpectedCtr(3);
      const potentialClicksGain = Math.round(impressions * (targetCtr - ctr));

      opportunities.push({
        query,
        page,
        position: Math.round(position * 10) / 10,
        impressions,
        clicks,
        ctr: Math.round(ctrPercent * 100) / 100,
        opportunityScore: Math.round(opportunityScore),
        potentialClicksGain: Math.max(0, potentialClicksGain),
        recommendation: generateRecommendation(position, ctr, impressions),
      });
    }

    // Sort by opportunity score (highest first) and limit
    opportunities.sort((a, b) => b.opportunityScore - a.opportunityScore);
    const topOpportunities = opportunities.slice(0, rowLimit);

    // Calculate summary
    const totalPotentialGain = topOpportunities.reduce(
      (sum, opp) => sum + opp.potentialClicksGain,
      0
    );

    const result = {
      dateRange: { startDate, endDate },
      filters: {
        positionRange: [minPosition, maxPosition],
        minImpressions,
        minClicks,
        maxCtr,
      },
      summary: {
        totalOpportunities: topOpportunities.length,
        totalQueriesAnalyzed: rows.length,
        totalPotentialClicksGain: totalPotentialGain,
        avgPosition: topOpportunities.length > 0
          ? Math.round(
              topOpportunities.reduce((sum, o) => sum + o.position, 0) / topOpportunities.length * 10
            ) / 10
          : 0,
        avgImpressions: topOpportunities.length > 0
          ? Math.round(
              topOpportunities.reduce((sum, o) => sum + o.impressions, 0) / topOpportunities.length
            )
          : 0,
      },
      opportunities: topOpportunities,
    };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (error: any) {
    handleApiError(error, 'find quick wins');
  }
}
