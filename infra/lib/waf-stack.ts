import { Stack, type StackProps, aws_wafv2 as wafv2 } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export interface MeetUpWafStackProps extends StackProps {
  /** Requests per 5 minutes from one IP address above which that address is blocked. */
  readonly rateLimit: number;
}

/**
 * Opt-in (`-c wafEnabled=true`): an AWS WAF web ACL for the CloudFront distribution with a single
 * rate-based rule per client IP. A web ACL for CloudFront must be created in us-east-1, hence its
 * own stack. Costs about 6 USD/month (web ACL 5 + rule 1) plus 0.60 USD per million requests.
 */
export class MeetUpWafStack extends Stack {
  readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: MeetUpWafStackProps) {
    super(scope, id, props);
    const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      sampledRequestsEnabled: true,
      metricName,
    });
    const acl = new wafv2.CfnWebACL(this, 'WebAcl', {
      description: 'meet-up: per-IP rate limit in front of CloudFront',
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: visibility('MeetUpWebAcl'),
      rules: [
        {
          name: 'RateLimitPerIp',
          priority: 0,
          action: { block: {} },
          statement: { rateBasedStatement: { limit: props.rateLimit, aggregateKeyType: 'IP' } },
          visibilityConfig: visibility('MeetUpRateLimitPerIp'),
        },
      ],
    });
    this.webAclArn = acl.attrArn;
  }
}
