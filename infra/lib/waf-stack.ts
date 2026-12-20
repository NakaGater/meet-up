import { Stack, type StackProps, aws_wafv2 as wafv2 } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/** Requests per 5 minutes from one IP address above which that address is blocked, per class of path. */
export interface WafRateLimits {
  /** Everything that is in no other class: the board API and the site itself. */
  readonly general: number;
  /** `/webhooks/*`: what anybody can call without a key (the path holds the secret, not the caller). */
  readonly webhook: number;
  /** The sign-in round trip (`/oauth/*`) and the first step of joining (`/api/join`): callable without a key, and shared by all callers through a route throttle. */
  readonly signin: number;
  /** WebSocket handshakes (`/ws`). Frames on an open socket never reach WAF. */
  readonly ws: number;
  /** `/api/admin/*`: the strictest, it guards the admin key against guessing. */
  readonly admin: number;
}

export interface MeetUpWafStackProps extends StackProps {
  readonly rateLimits: WafRateLimits;
}

/**
 * What a client gets from a rate rule (third audit, I1): 429 with the JSON error code the app itself uses
 * for `rate_limited` and a `Retry-After`, so that a client treats both alike, as something that passes.
 * (WAF's default would be a 403 with an HTML body, which reads like a refused key.) An address stays
 * blocked until its count for the trailing window is under the limit again; WAF re-evaluates that every
 * few seconds, so "try again in half a minute" is the honest hint.
 */
export const WAF_RATE_LIMITED = { status: 429, bodyKey: 'rateLimited', body: '{"error":"rate_limited"}', retryAfterSeconds: 30 } as const;

/** Path prefixes of the classes that have their own rate limit (the general class is "none of these"). */
export const WAF_PATH_CLASSES = {
  admin: ['/api/admin/'],
  webhook: ['/webhooks/'],
  // Security review, M3: what anybody can call without a key besides the webhooks: the sign-in round trip
  // (`/oauth/*`) and the first step of joining (`/api/join`). The route throttle of the sign-in routes is
  // shared by all callers: this per-address limit, far below it, is what keeps one address from using it up.
  // Its own class (not the webhook one) so that a person signing in is not counted with Slack's deliveries
  // and the limit can be much tighter.
  signin: ['/oauth/', '/api/join'],
  ws: ['/ws'],
} as const;

/**
 * The AWS WAF web ACL of the CloudFront distribution (second audit, N5: on by default, opt out with
 * `-c wafEnabled=false`). A web ACL for CloudFront must be created in us-east-1, hence its own stack.
 *
 * Rules, in order of evaluation:
 *  0-3  one rate-based rule per client IP for each class of path that has its own limit (admin,
 *       webhook, sign-in, WebSocket handshake), scoped down to that path prefix. Third audit, I2: the prefix is
 *       compared with the path as the origin will understand it, not as it was sent: URL-decoded and
 *       normalised (`/api/%61dmin/x`, `/api//admin/x`, `/api/./admin/x`, `/x/../api/admin/x` are all in
 *       the admin class). Not lower-cased: paths are case-sensitive at CloudFront and API Gateway alike,
 *       `/api/Admin/x` is no admin route (the function answers 404) and belongs to the general class;
 *  4    one for everything else. API Gateway throttling is shared by all callers of a route; these
 *       rules are what stops ONE address from using it up (third audit, I1: they are the binding
 *       limit, the route throttles a backstop far above them; see `DEFAULT_CONFIG` in config.ts).
 *       A blocked address is answered 429 `{"error":"rate_limited"}` with `Retry-After` (WAF_RATE_LIMITED).
 *  5    AWSManagedRulesKnownBadInputsRuleSet, BLOCKING: request patterns that are never legitimate
 *       here (Log4j / JNDI strings, known exploit probes, bad hosts and paths).
 *  6    AWSManagedRulesCommonRuleSet, COUNT only: it holds rules that a JSON API carrying free
 *       meeting text trips by design (SizeRestrictions_BODY refuses bodies over 8 KB, the transcript
 *       ingest sends up to 256 KB; the cross-site-scripting and generic body rules match ordinary
 *       prose and code quoted in a note). In count mode its matches show up as metrics, to judge
 *       which rules could be switched to block for a given deployment.
 *
 * Decision (fourth audit): the Slack events route (`/webhooks/slack/events`) stays in the webhook class and
 * gets no higher limit of its own, although Slack delivers from few addresses. The per-IP limit must stay
 * under what the route's own throttle lets through (5 requests/s = 1,500 per 5 minutes, shared by all
 * callers), or one address, which need not be Slack's (the path holds no secret, a request is refused only
 * by the function), could use the route up and keep the real events out (I1). 600 per 5 minutes from ONE
 * address is 2 messages a second, for minutes, in the channels the bot was invited to; Slack spreads its
 * deliveries over several addresses and retries a refused event (after about 1 and 5 minutes). What is
 * lost beyond that is a board that does not appear, never one shown to the wrong people. A workspace that
 * busy raises `wafWebhookRateLimit` together with `webhookRateLimit`.
 *
 * Decision: `sampledRequestsEnabled` is off everywhere. Sampled requests keep the full URI for hours,
 * readable with `wafv2:GetSampledRequests`; the path of a webhook request ends in the secret of the
 * webhook URL (N4), which must not be recorded anywhere. For the same reason no WAF logging is set up.
 *
 * Cost: 5 USD (web ACL) + 7 x 1 USD (rules; a managed rule group counts as one) = 12 USD/month, plus
 * 0.60 USD per million requests (about 1,050 of the 1,500 WCU the base price includes; the two text
 * transformations of the third audit cost 10 WCU each per rule that uses them, the custom response nothing).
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
        textTransformations: [
          { priority: 0, type: 'URL_DECODE' },
          { priority: 1, type: 'NORMALIZE_PATH' },
        ],
      },
    });
    /** A path of the class: any of its prefixes. */
    const inClass = (prefixes: readonly string[]): wafv2.CfnWebACL.StatementProperty =>
      prefixes.length === 1 ? startsWith(prefixes[0] as string) : { orStatement: { statements: prefixes.map(startsWith) } };
    const rateRule = (name: string, priority: number, limit: number, scopeDownStatement: wafv2.CfnWebACL.StatementProperty): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      action: {
        block: {
          customResponse: {
            responseCode: WAF_RATE_LIMITED.status,
            customResponseBodyKey: WAF_RATE_LIMITED.bodyKey,
            responseHeaders: [{ name: 'Retry-After', value: String(WAF_RATE_LIMITED.retryAfterSeconds) }],
          },
        },
      },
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
      customResponseBodies: { [WAF_RATE_LIMITED.bodyKey]: { contentType: 'APPLICATION_JSON', content: WAF_RATE_LIMITED.body } },
      rules: [
        rateRule('RateLimitAdminPerIp', 0, props.rateLimits.admin, inClass(WAF_PATH_CLASSES.admin)),
        rateRule('RateLimitWebhookPerIp', 1, props.rateLimits.webhook, inClass(WAF_PATH_CLASSES.webhook)),
        rateRule('RateLimitSigninPerIp', 2, props.rateLimits.signin, inClass(WAF_PATH_CLASSES.signin)),
        rateRule('RateLimitWsPerIp', 3, props.rateLimits.ws, inClass(WAF_PATH_CLASSES.ws)),
        rateRule('RateLimitPerIp', 4, props.rateLimits.general, {
          notStatement: { statement: inClass(Object.values(WAF_PATH_CLASSES).flat()) },
        }),
        managed('AWSManagedRulesKnownBadInputsRuleSet', 5, false),
        managed('AWSManagedRulesCommonRuleSet', 6, true),
      ],
    });
    this.webAclArn = acl.attrArn;
  }
}
