/**
 * Detect Performance Issues Tool
 * Identify sudden drops in traffic, rankings, or CTR
 */

import { google } from 'googleapis';
import { OAuth2Client } from '../types/index.js';
import { handleApiError, retryWithBackoff, validateSiteUrl, SearchConsoleError } from '../utils/error-handler.js';

export const name = 'detect_performance_issues';

export const description =
  'Detect pages or queries with significant performance drops (traffic, rankings, CTR). Compares recent period to previous period and highlights concerning declines.';

export const inputSchema = {
  type: 'object',
  properties: {
    siteUrl: {
      type: 'string',
      description: 'The site URL (e.g., "https://example.com/" or "sc-domain:example.com")',
    },
    comparisonDays: {
      type: 'number',
      description: 'Number of days to compare (default: 7). Compares last N days to previous N days.',
      default: 7,
    },
    dimensions: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['query', 'page', 'device', 'country'],
      },
      description: 'Dimensions to analyze (default: ["page"])',
      default: ['page'],
    },
    thresholds: {
      type: 'object',
      properties: {
        clicksDrop: {
          type: 'number',
          description: 'Minimum percentage drop in clicks to flag (default: 20)',
          default: 20,
        },
        impressionsDrop: {
          type: 'number',
          description: 'Minimum percentage drop in impressions to flag (default: 30)',
          default: 30,
        },
        positionIncrease: {
          type: 'number',
          description: 'Minimum position increase (worse ranking) to flag (default: 5)',
          default: 5,
        },
        ctrDrop: {
          type: 'number',
          description: 'Minimum percentage drop in CTR to flag (default: 20)',
          default: 20,
        },
      },
      description: 'Thresholds for flagging performance issues',
    },
    minImpressions: {
      type: 'number',
      description: 'Minimum impressions in previous period to consider (default: 100)',
      default: 100,
    },
    rowLimit: {
      type: 'number',
      description: 'Maximum rows to analyze (default: 500, max: 5000)',
      default: 500,
    },
  },
  required: ['siteUrl'],
};

interface DetectIssuesRequest {
  siteUrl: string;
  comparisonDays?: number;
  dimensions?: string[];
  thresholds?: {
    clicksDrop?: number;
    impressionsDrop?: number;
    positionIncrease?: number;
    ctrDrop?: number;
  };
  minImpressions?: number;
  rowLimit?: number;
}

type IssueSeverity = 'critical' | 'warning' | 'info';

interface PerformanceIssue {
  keys: string[];
  severity: IssueSeverity;
  issues: string[];
  metrics: {
    clicks: { current: number; previous: number; changePercent: number };
    impressions: { current: number; previous: number; changePercent: number };
    position: { current: number; previous: number; change: number };
    ctr: { current: number; previous: number; changePercent: number };
  };
}

/**
 * Calculate date range strings for comparison
 */
function getDateRanges(comparisonDays: number): {
  currentStart: string;
  currentEnd: string;
  previousStart: string;
  previousEnd: string;
} {
  const today = new Date();
  // GSC data has ~2 day delay, so end date is 2 days ago
  const currentEnd = new Date(today);
  currentEnd.setDate(currentEnd.getDate() - 2);

  const currentStart = new Date(currentEnd);
  currentStart.setDate(currentStart.getDate() - comparisonDays + 1);

  const previousEnd = new Date(currentStart);
  previousEnd.setDate(previousEnd.getDate() - 1);

  const previousStart = new Date(previousEnd);
  previousStart.setDate(previousStart.getDate() - comparisonDays + 1);

  const formatDate = (d: Date): string => d.toISOString().split('T')[0];

  return {
    currentStart: formatDate(currentStart),
    currentEnd: formatDate(currentEnd),
    previousStart: formatDate(previousStart),
    previousEnd: formatDate(previousEnd),
  };
}

/**
 * Determine severity based on the types and magnitudes of issues
 */
function determineSeverity(
  clicksDropPercent: number,
  impressionsDropPercent: number,
  positionChange: number,
  thresholds: { clicksDrop: number; impressionsDrop: number; positionIncrease: number; ctrDrop: number }
): IssueSeverity {
  // Critical: Major drops in multiple metrics or extreme single metric drop
  if (
    (clicksDropPercent <= -50 && impressionsDropPercent <= -30) ||
    clicksDropPercent <= -70 ||
    impressionsDropPercent <= -60
  ) {
    return 'critical';
  }

  // Warning: Significant drops meeting thresholds
  if (
    clicksDropPercent <= -thresholds.clicksDrop ||
    (impressionsDropPercent <= -thresholds.impressionsDrop && positionChange >= thresholds.positionIncrease)
  ) {
    return 'warning';
  }

  return 'info';
}

/**
 * Handler for detecting performance issues
 */
export async function handler(args: DetectIssuesRequest, authClient: OAuth2Client) {
  const searchconsole = google.searchconsole({ version: 'v1', auth: authClient });

  const {
    siteUrl,
    comparisonDays = 7,
    dimensions = ['page'],
    thresholds = {},
    minImpressions = 100,
    rowLimit = 500,
  } = args;

  // Apply default thresholds
  const effectiveThresholds = {
    clicksDrop: thresholds.clicksDrop ?? 20,
    impressionsDrop: thresholds.impressionsDrop ?? 30,
    positionIncrease: thresholds.positionIncrease ?? 5,
    ctrDrop: thresholds.ctrDrop ?? 20,
  };

  // Validate inputs
  validateSiteUrl(siteUrl);

  if (comparisonDays < 1 || comparisonDays > 90) {
    throw new SearchConsoleError(
      'Invalid comparison days',
      400,
      'comparisonDays must be between 1 and 90'
    );
  }

  if (rowLimit < 1 || rowLimit > 5000) {
    throw new SearchConsoleError(
      'Invalid row limit',
      400,
      'rowLimit must be between 1 and 5000'
    );
  }

  const dateRanges = getDateRanges(comparisonDays);

  try {
    // Fetch data for both periods in parallel
    const [currentResponse, previousResponse] = await Promise.all([
      retryWithBackoff(async () => {
        return await searchconsole.searchanalytics.query({
          siteUrl,
          requestBody: {
            startDate: dateRanges.currentStart,
            endDate: dateRanges.currentEnd,
            dimensions,
            rowLimit,
          },
        });
      }),
      retryWithBackoff(async () => {
        return await searchconsole.searchanalytics.query({
          siteUrl,
          requestBody: {
            startDate: dateRanges.previousStart,
            endDate: dateRanges.previousEnd,
            dimensions,
            rowLimit,
          },
        });
      }),
    ]);

    const currentRows = currentResponse.data.rows || [];
    const previousRows = previousResponse.data.rows || [];

    // Create maps for lookup
    const currentMap = new Map<string, any>();
    currentRows.forEach((row) => {
      const key = row.keys?.join('|') || 'total';
      currentMap.set(key, row);
    });

    const previousMap = new Map<string, any>();
    previousRows.forEach((row) => {
      const key = row.keys?.join('|') || 'total';
      previousMap.set(key, row);
    });

    // Find issues - analyze rows from previous period that had significant metrics
    const issues: PerformanceIssue[] = [];

    for (const [key, prevRow] of previousMap) {
      // Skip rows with too few impressions
      if ((prevRow.impressions || 0) < minImpressions) {
        continue;
      }

      const currentRow = currentMap.get(key);
      const currentClicks = currentRow?.clicks || 0;
      const currentImpressions = currentRow?.impressions || 0;
      const currentPosition = currentRow?.position || 0;
      const currentCtr = currentRow?.ctr || 0;

      const prevClicks = prevRow.clicks || 0;
      const prevImpressions = prevRow.impressions || 0;
      const prevPosition = prevRow.position || 0;
      const prevCtr = prevRow.ctr || 0;

      // Calculate percentage changes
      const clicksChangePercent = prevClicks > 0
        ? ((currentClicks - prevClicks) / prevClicks) * 100
        : 0;
      const impressionsChangePercent = prevImpressions > 0
        ? ((currentImpressions - prevImpressions) / prevImpressions) * 100
        : 0;
      const positionChange = currentPosition - prevPosition; // Positive = worse (higher number)
      const ctrChangePercent = prevCtr > 0
        ? ((currentCtr - prevCtr) / prevCtr) * 100
        : 0;

      // Check if any threshold is breached
      const issueList: string[] = [];

      if (clicksChangePercent <= -effectiveThresholds.clicksDrop) {
        issueList.push(`Clicks dropped ${Math.abs(clicksChangePercent).toFixed(1)}%`);
      }
      if (impressionsChangePercent <= -effectiveThresholds.impressionsDrop) {
        issueList.push(`Impressions dropped ${Math.abs(impressionsChangePercent).toFixed(1)}%`);
      }
      if (positionChange >= effectiveThresholds.positionIncrease) {
        issueList.push(`Position worsened by ${positionChange.toFixed(1)} places`);
      }
      if (ctrChangePercent <= -effectiveThresholds.ctrDrop) {
        issueList.push(`CTR dropped ${Math.abs(ctrChangePercent).toFixed(1)}%`);
      }

      // Only add if there are issues
      if (issueList.length > 0) {
        const severity = determineSeverity(
          clicksChangePercent,
          impressionsChangePercent,
          positionChange,
          effectiveThresholds
        );

        issues.push({
          keys: prevRow.keys || [],
          severity,
          issues: issueList,
          metrics: {
            clicks: {
              current: currentClicks,
              previous: prevClicks,
              changePercent: Math.round(clicksChangePercent * 10) / 10,
            },
            impressions: {
              current: currentImpressions,
              previous: prevImpressions,
              changePercent: Math.round(impressionsChangePercent * 10) / 10,
            },
            position: {
              current: Math.round(currentPosition * 10) / 10,
              previous: Math.round(prevPosition * 10) / 10,
              change: Math.round(positionChange * 10) / 10,
            },
            ctr: {
              current: Math.round(currentCtr * 1000) / 10, // Convert to percentage
              previous: Math.round(prevCtr * 1000) / 10,
              changePercent: Math.round(ctrChangePercent * 10) / 10,
            },
          },
        });
      }
    }

    // Sort by severity (critical first) then by clicks drop magnitude
    issues.sort((a, b) => {
      const severityOrder = { critical: 0, warning: 1, info: 2 };
      if (severityOrder[a.severity] !== severityOrder[b.severity]) {
        return severityOrder[a.severity] - severityOrder[b.severity];
      }
      // Within same severity, sort by clicks change (most negative first)
      return a.metrics.clicks.changePercent - b.metrics.clicks.changePercent;
    });

    // Calculate summary
    const summary = {
      totalAnalyzed: previousMap.size,
      issuesFound: issues.length,
      bySeverity: {
        critical: issues.filter((i) => i.severity === 'critical').length,
        warning: issues.filter((i) => i.severity === 'warning').length,
        info: issues.filter((i) => i.severity === 'info').length,
      },
    };

    const result = {
      dateRanges: {
        current: { start: dateRanges.currentStart, end: dateRanges.currentEnd },
        previous: { start: dateRanges.previousStart, end: dateRanges.previousEnd },
      },
      thresholds: effectiveThresholds,
      dimensions,
      summary,
      issues,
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
    handleApiError(error, 'detect performance issues');
  }
}
