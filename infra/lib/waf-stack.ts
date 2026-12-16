import { Stack, type StackProps, aws_wafv2 as wafv2 } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/** Requests per 5 minutes from one IP address above which that address is blocked, per class of path. */
export interface WafRateLimits {
  /** Everything that is in no other class: the board API and the site itself. */
  readonly general: number;
  /** `/webhooks/*`. */
  readonly webhook: number;
  /** WebSocket handshakes (`/ws`). Frames on an open socket never reach WAF. */
  readonly ws: number;
  /** `/api/admin/*`: the strictest, it guards the admin key against guessing. */
  readonly admin: number;
}

export interface MeetUpWafStackProps extends StackProps {
  readonly rateLimits: WafRateLimits;
}

/** Path prefixes of the classes that have their own rate limit (the general class is "none of these"). */
export const WAF_PATH_CLASSES = { admin: '/api/admin/', webhook: '/webhooks/', ws: '/ws' } as const;

/**
 * The AWS WAF web ACL of the CloudFront distribution (second audit, N5: on by default, opt out with
 * `-c wafEnabled=false`). A web ACL for CloudFront must be created in us-east-1, hence its own stack.
 *
 * Rules, in order of evaluation:
 *  0-2  one rate-based rule per client IP for each class of path that has its own limit (admin,
 *       webhook, WebSocket handshake), scoped down to that path prefix;
 *  3    one for everything else. API Gateway throttling is shared by all callers of a route; these
 *       rules are what stops ONE address from using it up.
 *  4    AWSManagedRulesKnownBadInputsRuleSet, BLOCKING: request patterns that are never legitimate
 *       here (Log4j / JNDI strings, known exploit probes, bad hosts and paths).
 *  5    AWSManagedRulesCommonRuleSet, COUNT only: it holds rules that a JSON API carrying free
 *       meeting text trips by design (SizeRestrictions_BODY refuses bodies over 8 KB, the transcript
 *       ingest sends up to 256 KB; the cross-site-scripting and generic body rules match ordinary
 *       prose and code quoted in a note). In count mode its matches show up as metrics, to judge
 *       which rules could be switched to block for a given deployment.
 *
 * Decision: `sampledRequestsEnabled` is off everywhere. Sampled requests keep the full URI for hours,
 * readable with `wafv2:GetSampledRequests`; the path of a webhook request ends in the secret of the
 * webhook URL (N4), which must not be recorded anywhere. For the same reason no WAF logging is set up.
 *
 * Cost: 5 USD (web ACL) + 6 x 1 USD (rules; a managed rule group counts as one) = 11 USD/month, plus
 * 0.60 USD per million requests (about 950 of the 1,500 WCU the base price includes).
 */
export class MeetUpWafStack extends Stack {
  readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: MeetUpWafStackProps) {
    super(scope, id, props);
    const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      sampledRequestsEnabled: false,
      metricName,
    });
    const startsWith = (prefix: string): wafv2.CfnWebACL.StatementProperty => ({
      byteMatchStatement: {
        fieldToMatch: { uriPath: {} },
        positionalConstraint: 'STARTS_WITH',
        searchString: prefix,
        textTransformations: [{ priority: 0, type: 'NONE' }],
      },
    });
    const classes = Object.entries(WAF_PATH_CLASSES) as Array<[keyof typeof WAF_PATH_CLASSES, string]>;
    const rateRule = (name: string, priority: number, limit: number, scopeDownStatement: wafv2.CfnWebACL.StatementProperty): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      action: { block: {} },
      statement: { rateBasedStatement: { limit, aggregateKeyType: 'IP', evaluationWindowSec: 300, scopeDownStatement } },
      visibilityConfig: visibility(`MeetUp${name}`),
    });
    const managed = (name: string, priority: number, count: boolean): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      overrideAction: count ? { count: {} } : { none: {} },
      statement: { managedRuleGroupStatement: { vendorName: 'AWS', name } },
      visibilityConfig: visibility(`MeetUp${name}`),
    });
    const acl = new wafv2.CfnWebACL(this, 'WebAcl', {
      description: 'meet-up: per-IP rate limits per class of path and AWS managed rules in front of CloudFront',
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: visibility('MeetUpWebAcl'),
      rules: [
        rateRule('RateLimitAdminPerIp', 0, props.rateLimits.admin, startsWith(WAF_PATH_CLASSES.admin)),
        rateRule('RateLimitWebhookPerIp', 1, props.rateLimits.webhook, startsWith(WAF_PATH_CLASSES.webhook)),
        rateRule('RateLimitWsPerIp', 2, props.rateLimits.ws, startsWith(WAF_PATH_CLASSES.ws)),
        rateRule('RateLimitPerIp', 3, props.rateLimits.general, {
          notStatement: { statement: { orStatement: { statements: classes.map(([, prefix]) => startsWith(prefix)) } } },
        }),
        managed('AWSManagedRulesKnownBadInputsRuleSet', 4, false),
        managed('AWSManagedRulesCommonRuleSet', 5, true),
      ],
    });
    this.webAclArn = acl.attrArn;
  }
}
