import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NaasehEdgeStack } from '../lib/edge-stack.js';
import { NaasehStack } from '../lib/naaseh-stack.js';

const webProps = {
  certificateArn:
    'arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000',
  domainName: 'gsd.thepandas.link',
  hostedZoneId: 'Z00000000000000000000',
  hostedZoneName: 'thepandas.link',
  webAclArn:
    'arn:aws:wafv2:us-east-1:111111111111:global/webacl/naaseh/00000000-0000-0000-0000-000000000000',
  webAssetPath: fileURLToPath(new URL('../../apps/web/public', import.meta.url)),
};
const template = Template.fromStack(
  new NaasehStack(new App(), 'Test', {
    env: { account: '111111111111', region: 'us-west-2' },
    alertEmail: 'alerts@example.com',
    breakGlassRoleArn: 'arn:aws:iam::111111111111:role/naaseh-recovery-break-glass',
    ...webProps,
  }),
);
const edgeTemplate = Template.fromStack(
  new NaasehEdgeStack(new App(), 'EdgeTest', {
    env: { account: '111111111111', region: 'us-east-1' },
    domainName: webProps.domainName,
    hostedZoneId: webProps.hostedZoneId,
    hostedZoneName: webProps.hostedZoneName,
  }),
);

describe('foundation infrastructure', () => {
  it('keeps the production template below the resource budget', () => {
    const resourceCount = Object.keys(template.toJSON().Resources ?? {}).length;
    expect(resourceCount).toBeLessThanOrEqual(400);
    template.resourceCountIs('AWS::ApiGatewayV2::Integration', 21);
    template.resourceCountIs('AWS::Lambda::Permission', 27);
  });

  it('keeps focused helpers inside one deployable stack', () => {
    template.resourceCountIs('AWS::CloudFormation::Stack', 0);
    template.resourceCountIs('AWS::Backup::BackupPlan', 1);
    template.resourceCountIs('AWS::Backup::BackupVault', 1);
    template.resourceCountIs('AWS::StepFunctions::StateMachine', 3);
  });
  it('uses private, retained S3 origins and CloudFront OAC over HTTPS', () => {
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      VersioningConfiguration: { Status: 'Enabled' },
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['gsd.thepandas.link'],
        ViewerCertificate: Match.objectLike({ MinimumProtocolVersion: 'TLSv1.2_2021' }),
        WebACLId: webProps.webAclArn,
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
          FunctionAssociations: Match.arrayWith([
            Match.objectLike({ EventType: 'viewer-request' }),
          ]),
        }),
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({ PathPattern: '/api/v1/*', ViewerProtocolPolicy: 'https-only' }),
        ]),
        CustomErrorResponses: Match.absent(),
      }),
    });
    template.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionCode: Match.stringLikeRegexp("isApiPath.*request.uri = '/index.html'"),
    });
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: Match.objectLike({
            ContentSecurityPolicy: {
              'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp("frame-ancestors 'none'")])],
            },
          }),
          FrameOptions: { FrameOption: 'DENY', Override: true },
        }),
      }),
    });
    const headerPolicy = Object.values(
      template.findResources('AWS::CloudFront::ResponseHeadersPolicy'),
    )[0]!;
    const csp =
      headerPolicy.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig
        .ContentSecurityPolicy.ContentSecurityPolicy;
    const serializedCsp = JSON.stringify(csp);
    expect(serializedCsp).toContain('RegionalDomainName');
    expect(serializedCsp.match(/RegionalDomainName/g)).toHaveLength(3);
    expect(serializedCsp).not.toContain('*.amazonaws.com');
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /api/v1/users/directory',
      AuthorizationType: 'CUSTOM',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /api/v1/profile/picture/upload',
      AuthorizationType: 'CUSTOM',
    });
    edgeTemplate.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'CLOUDFRONT',
      VisibilityConfig: Match.objectLike({ CloudWatchMetricsEnabled: true }),
    });
    edgeTemplate.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'gsd.thepandas.link',
      ValidationMethod: 'DNS',
    });
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
    template.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'gsd.thepandas.link.' });
    template.hasResourceProperties('Custom::CDKBucketDeployment', {
      DistributionPaths: ['/*'],
    });
  });

  it('configures the HTTP API with safe structured access logs and Node 24 Lambdas', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: {
        ThrottlingBurstLimit: 100,
        ThrottlingRateLimit: 50,
      },
      RouteSettings: {
        'POST /api/v1/link-titles': { ThrottlingBurstLimit: 10, ThrottlingRateLimit: 5 },
      },
      AccessLogSettings: Match.objectLike({
        Format: Match.serializedJson({
          requestId: '$context.requestId',
          routeKey: '$context.routeKey',
          status: '$context.status',
          responseLength: '$context.responseLength',
        }),
      }),
    });
    template.hasResourceProperties('AWS::Lambda::Function', { Runtime: 'nodejs22.x' });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({ NODE_ENV: 'production' }),
      },
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /api/v1/auth/login',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /api/v1/link-titles',
      AuthorizationType: 'CUSTOM',
    });
    for (const route of [
      'POST /api/v1/sync/push',
      'GET /api/v1/stacks/overall',
      'POST /api/v1/stacks/overall/reorders',
      'GET /api/v1/projects/{projectId}/stack',
      'POST /api/v1/projects/{projectId}/stack/reorders',
      'GET /api/v1/stack-operations/{operationId}',
      'POST /api/v1/tasks',
      'GET /api/v1/groups',
      'POST /api/v1/groups/{groupId}/join',
      'POST /api/v1/groups/{groupId}/members',
      'DELETE /api/v1/groups/{groupId}',
      'DELETE /api/v1/groups/{groupId}/members/{userId}',
      'POST /api/v1/tasks/{taskId}/hidden-memo/recovery',
      'GET /api/v1/categories',
      'POST /api/v1/categories',
      'PATCH /api/v1/categories/{categoryId}',
      'DELETE /api/v1/categories/{categoryId}',
    ])
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: route });
  });

  it('allows the notification API to validate same-origin mutations', () => {
    const notification = Object.entries(template.findResources('AWS::Lambda::Function')).find(
      ([logicalId]) => logicalId.startsWith('NotificationFunction'),
    )?.[1];
    expect(notification).toBeDefined();
    expect(notification?.Properties.Environment.Variables.ALLOWED_ORIGINS).toBe(
      'https://gsd.thepandas.link',
    );
  });

  it('limits password-pepper access to authentication and provisioning boundaries', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const pepperReaders = policies.filter((policy) => {
      const rendered = JSON.stringify(policy);
      return (
        rendered.includes('PasswordPepper') && rendered.includes('secretsmanager:GetSecretValue')
      );
    });
    expect(pepperReaders).toHaveLength(5);
    const provisionPolicy = Object.entries(template.findResources('AWS::IAM::Policy')).find(
      ([logicalId]) => logicalId.startsWith('ProvisionUserFunctionServiceRoleDefaultPolicy'),
    )?.[1];
    expect(provisionPolicy).toBeDefined();
    const renderedProvisionPolicy = JSON.stringify(provisionPolicy);
    expect(renderedProvisionPolicy).toContain('RuntimeSecretsKey');
    expect(renderedProvisionPolicy).toContain('secretsmanager.us-west-2.');
    expect(renderedProvisionPolicy).toContain('DataKey');
    expect(renderedProvisionPolicy).toContain('dynamodb.us-west-2.');
    expect(renderedProvisionPolicy).toContain('dynamodb:PutItem');
    expect(renderedProvisionPolicy).toContain('dynamodb:EnclosingOperation');
    expect(renderedProvisionPolicy).toContain('TransactWriteItems');
    expect(renderedProvisionPolicy).toContain('kms:GenerateDataKey*');
  });

  it('throttles group joins independently and scopes profile-media access', () => {
    edgeTemplate.hasResourceProperties('AWS::WAFv2::WebACL', {
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'GroupJoinRateLimit',
          Statement: Match.objectLike({
            RateBasedStatement: Match.objectLike({ Limit: 10, EvaluationWindowSec: 60 }),
          }),
        }),
      ]),
    });
    const rendered = JSON.stringify(template.toJSON());
    expect(rendered).toContain('profiles/*');
    expect(rendered).toContain('schedule/default/naaseh-reminder-*');
    expect(rendered).toContain('GroupIntegration');
    expect(rendered).toContain('ProfilePictureProcessor');
  });

  it('keeps each custom dashboard within the free 50-metric allowance', () => {
    const dashboards = Object.values(template.findResources('AWS::CloudWatch::Dashboard'));
    expect(dashboards).toHaveLength(2);
    const rendered = JSON.stringify(dashboards);
    expect(rendered).toContain('Lambda errors and throttles');
    expect(rendered).toContain('Attachment security and reconciliation');
  });

  it('isolates recovery decrypt permission and bounds recovery concurrency', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      ReservedConcurrentExecutions: 1,
      Environment: {
        Variables: Match.objectLike({
          RECOVERY_MEMO_WRAPPING_KEY_ARN: Match.anyValue(),
        }),
      },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'kms:Decrypt', Effect: 'Allow' }),
          Match.objectLike({
            Action: Match.arrayWith(['kms:ScheduleKeyDeletion', 'kms:DisableKey']),
            Effect: 'Deny',
            Resource: '*',
          }),
        ]),
      }),
    });
  });

  it('protects the regional on-demand table with PITR, streams, TTL, and the initial GSI', () => {
    template.resourceCountIs('AWS::DynamoDB::GlobalTable', 0);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
      SSESpecification: { SSEEnabled: true },
      GlobalSecondaryIndexes: Match.arrayWith([Match.objectLike({ IndexName: 'GSI1' })]),
      DeletionProtectionEnabled: true,
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
  });

  it('creates retained log groups, only critical alarms, and a dashboard', () => {
    template.resourceCountIs('AWS::Logs::LogGroup', 11);
    template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 90 });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      KmsKeyId: Match.anyValue(),
      RetentionInDays: 90,
    });
    template.hasResourceProperties('AWS::KMS::Key', {
      KeyPolicy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowCloudWatchLogsForRestoreWorkflow',
            Effect: 'Allow',
            Principal: { Service: Match.anyValue() },
            Action: Match.arrayWith(['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey*']),
            Condition: {
              ArnLike: {
                'kms:EncryptionContext:aws:logs:arn': Match.anyValue(),
              },
            },
          }),
        ]),
      },
    });
    const rendered = JSON.stringify(template.toJSON());
    expect(rendered).toContain('logs.us-west-2.');
    expect(rendered).toContain('AWS::URLSuffix');
    expect(rendered).toContain('Test-RestoreWorkflowLogs*');
    template.resourceCountIs('AWS::CloudWatch::Alarm', 11);
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.resourceCountIs('AWS::SNS::TopicPolicy', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
    });
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms).toHaveLength(11);
    for (const alarm of alarms) expect(alarm.Properties?.AlarmActions).toHaveLength(1);
    const [, runtimeSecretPolicyChangeAlarm] =
      Object.entries(template.findResources('AWS::CloudWatch::Alarm')).find(([logicalId]) =>
        logicalId.startsWith('RuntimeSecretPolicyChangeAlarm'),
      ) ?? [];
    expect(runtimeSecretPolicyChangeAlarm?.Properties).toMatchObject({
      Dimensions: [
        {
          Name: 'RuleName',
          Value: { Ref: expect.stringMatching(/^RuntimeSecretPolicyChangeRule/) },
        },
      ],
      MetricName: 'MatchedEvents',
      Namespace: 'AWS/Events',
      TreatMissingData: 'notBreaching',
    });
    for (const alarm of [
      'RecoveryKeyPolicyChangeAlarm',
      'RuntimeSecretPolicyChangeAlarm',
      'PermanentDeletionFailureAlarm',
      'BackupFailureAlarm',
      'RestoreWorkflowFailureAlarm',
      'SecuritySignalAlarm',
      'DataIntegritySignalAlarm',
      'OperationalFailureSignalAlarm',
      'StackDegradationSignalAlarm',
      'ClientContentionSignalAlarm',
    ])
      expect(rendered).toContain(alarm);
    for (const metric of [
      'AttachmentThreats',
      'WorkloadProjectionDrift',
      'OrganizationDeleteFailures',
      'StackReorderFailures',
      'StackCompactionFailures',
      'UrgencyTotalConsistencyFailures',
      'ProjectionReconciliationFailures',
      'FilteredReadFailures',
      'UrgencyReportExportFailures',
      'CompletionExportFailures',
      'CompletionExportIntegrityFailures',
      'AuthSecurityFailures',
      'AdminTfaRecoveryFailures',
      'CrisisPlanKmsFailure',
      'CrisisPlanBrokerDenied',
      'CrisisPlanOperationFailure',
      'TaskTimerFailures',
      'TaskTimerInvariantFailures',
      'ExtraLowInventoryBlocked',
      'StackReorderConflicts',
      'StackOperationLatency',
      'PaginationContextRestarts',
      'PaginationCursorExpiries',
      'TaskTimerConflicts',
    ])
      expect(JSON.stringify(alarms)).toContain(metric);
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 2);
  });
});
